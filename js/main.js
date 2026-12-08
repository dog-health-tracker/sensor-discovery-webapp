import {
    batteryLevelStatusUuid,
    batteryLevelUuid,
    firmwareRevisionUuid,
    flashDownloadUuid,
    flashRecordingUuid,
    flashStates,
    sensors,
    utcUuid,
} from "./sensors.js";
import {
    connect,
    disconnect,
    hasCharacteristic,
    isConnected,
    readValue,
    subscribe,
    writeValue,
} from "./bluetooth.js";
import {
    availableUpdate,
    fetchFirmwareImage,
    installFirmware,
    restartIntoFirmwareLoader,
} from "./firmware-update.js";
import { createFlashRecording, createRecorder } from "./recorder.js";
import { createSensorCard } from "./sensor-card.js";

const connectButton = document.getElementById("connect");
const linkStatus = document.getElementById("link-status");
const firmware = document.getElementById("firmware");
const battery = document.getElementById("battery");
const batteryFill = document.getElementById("battery-fill");
const batteryPercent = document.getElementById("battery-percent");
const batteryStatus = document.getElementById("battery-status");
const recordButton = document.getElementById("record");
const flashRecordButton = document.getElementById("flash-record");
const flashDownloadButton = document.getElementById("flash-download");
const statusLine = document.getElementById("status");
const linkRate = document.getElementById("link-rate");
const windowSelect = document.getElementById("window");
const sensorList = document.getElementById("sensors");

const recorder = createRecorder();
const savedWindow = localStorage.getItem("sensor-disc.chart-window");

if ([...windowSelect.options].some(option => option.value === savedWindow)) {
    windowSelect.value = savedWindow;
}

let timeOrigin = null;
let updateAvailable = false;
let updateImage = null;
let reconnectAfterUpdate = false;

// null when the device has no flash
let flashState = null;
let flashDownload = [];
let flashDownloadBytes = 0;

function sessionSeconds(microseconds) {
    if (timeOrigin === null) {
        timeOrigin = microseconds;
    }

    return (microseconds - timeOrigin) / 1e6;
}

function showStatus(text, isError) {
    statusLine.textContent = text;
    statusLine.classList.toggle("error", isError);
}

let redrawScheduled = false;

function requestRedraw() {
    if (redrawScheduled) {
        return;
    }

    redrawScheduled = true;
    window.setTimeout(() => requestAnimationFrame(() => {
        redrawScheduled = false;

        for (const card of cards) {
            card.redraw();
        }
    }), 100);
}

const cards = sensors.map(sensor =>
    createSensorCard(sensor, { recorder, sessionSeconds, showStatus, requestRedraw })
);

sensorList.append(...cards.map(card => card.element));

const cardsByElement = new Map(cards.map(card => [card.element, card]));
const cardObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
        cardsByElement.get(entry.target).setVisible(entry.isIntersecting);
    }
});

for (const card of cards) {
    cardObserver.observe(card.element);
    card.setWindow(Number(windowSelect.value));
}

function showBattery(view) {
    const percent = view.getUint8(0);

    battery.hidden = false;
    batteryFill.style.width = `${Math.min(100, percent)}%`;
    batteryFill.parentElement.classList.toggle("low", percent < 20);
    batteryPercent.textContent = `${percent}%`;
}

function showBatteryStatus(view) {
    const powerState = view.getUint16(1, true);
    const wiredPower = (powerState >> 1) & 0x03;
    const chargeState = (powerState >> 5) & 0x03;
    const faults = (powerState >> 12) & 0x07;

    batteryStatus.textContent = chargeState === 1
        ? "charging"
        : wiredPower === 1 && chargeState === 3 && faults === 0 ? "charged" : "";
    batteryStatus.hidden = batteryStatus.textContent === "";
    battery.classList.toggle("charging", chargeState === 1);
}

function refreshFlashButtons() {
    const flashRecording =
        flashState === flashStates.erasing || flashState === flashStates.recording;

    recordButton.disabled = !isConnected() || flashRecording || flashState === flashStates.downloading;
    flashRecordButton.disabled =
        flashState === null || recorder.isRecording() || flashState === flashStates.downloading;
    flashRecordButton.textContent = flashRecording ? "Stop recording to flash" : "Record to flash";
    flashRecordButton.classList.toggle("active", flashRecording);
    flashDownloadButton.disabled = flashState !== flashStates.idle || recorder.isRecording();
}

function finishFlashDownload() {
    const bytes = new Uint8Array(flashDownloadBytes);
    let offset = 0;

    for (const chunk of flashDownload) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }

    flashDownload = [];
    flashDownloadBytes = 0;

    try {
        const recording = createFlashRecording(bytes);
        const rows = recording.recorder.rowCount().toLocaleString();

        recording.recorder.download();

        if (recording.deviceName === null) {
            showStatus("The flash holds no recording. Saved an empty file.", false);

            return;
        }

        showStatus(
            `Saved ${rows} rows recorded on ${recording.deviceName} with firmware ` +
                `${recording.firmwareVersion}, started ${new Date(recording.startedAt).toLocaleString()}`,
            false
        );
    } catch (error) {
        showStatus(error.message, true);
    }
}

function showFlashState(view) {
    const previous = flashState;

    flashState = view.getUint8(0);
    refreshFlashButtons();

    if (flashState === flashStates.erasing) {
        showStatus("Erasing flash", false);
    } else if (flashState === flashStates.recording) {
        showStatus("Recording to flash", false);
    } else if (previous === flashStates.downloading) {
        finishFlashDownload();
    } else if (previous === flashStates.erasing || previous === flashStates.recording) {
        showStatus("Stopped recording to flash", false);
    }
}

function receiveFlashDownload(view) {
    if (flashState !== flashStates.downloading) {
        return;
    }

    flashDownload.push(new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength)));
    flashDownloadBytes += view.byteLength;
    showStatus(`Downloading from flash, ${Math.round(flashDownloadBytes / 1024).toLocaleString()} kB`, false);
}

function showDisconnected() {
    const downloaded = finishRecording();
    const flashDownloading = flashState === flashStates.downloading;

    linkStatus.textContent = "Not connected";
    linkStatus.classList.remove("connected");
    firmware.hidden = true;
    updateAvailable = false;
    showDeviceButton();
    battery.hidden = true;
    battery.classList.remove("charging");
    batteryStatus.textContent = "";
    batteryStatus.hidden = true;
    flashState = null;
    flashDownload = [];
    flashDownloadBytes = 0;
    refreshFlashButtons();

    for (const card of cards) {
        card.detach();
    }

    if (downloaded) {
        showStatus("Disconnected while recording. The CSV file was downloaded.", false);
    }

    if (flashDownloading) {
        showStatus("Disconnected while downloading from flash. Download again.", true);
    }
}

function showDeviceButton() {
    connectButton.disabled = false;
    connectButton.classList.toggle(
        "attention",
        updateImage !== null || (isConnected() ? updateAvailable : reconnectAfterUpdate)
    );

    if (updateImage !== null) {
        connectButton.textContent = "Install update on Sensor Disc DFU";

        return;
    }

    if (!isConnected()) {
        connectButton.textContent = reconnectAfterUpdate ? "Reconnect" : "Connect";

        return;
    }

    connectButton.textContent = updateAvailable ? "Update firmware" : "Disconnect";
}

connectButton.addEventListener("click", async () => {
    showRecordStatus();
    connectButton.disabled = true;
    connectButton.classList.remove("attention");

    if (updateImage !== null) {
        try {
            await installFirmware(updateImage, percent => {
                connectButton.textContent = `Installing ${percent}%`;
            });

            updateImage = null;
            reconnectAfterUpdate = true;
            showStatus("Firmware updated", false);
        } catch (error) {
            if (error.name !== "NotFoundError") {
                showStatus(error.message, true);
            }
        }

        showDeviceButton();

        return;
    }

    if (isConnected() && updateAvailable) {
        connectButton.textContent = "Restarting";

        try {
            const image = await fetchFirmwareImage();

            await restartIntoFirmwareLoader();
            updateImage = image;
        } catch (error) {
            showStatus(error.message, true);
        }

        showDeviceButton();

        return;
    }

    if (isConnected()) {
        await disconnect();
        showDisconnected();

        return;
    }

    connectButton.textContent = "Connecting";

    try {
        timeOrigin = null;

        const name = await connect(showDisconnected);

        reconnectAfterUpdate = false;
        linkStatus.textContent = `Connected to ${name}`;
        linkStatus.classList.add("connected");
        refreshFlashButtons();

        if (hasCharacteristic(utcUuid)) {
            const utc = new DataView(new ArrayBuffer(4));

            utc.setUint32(0, Math.floor(Date.now() / 1000), true);
            await writeValue(utcUuid, utc);
        }

        const firmwareRevision = await readValue(firmwareRevisionUuid);

        if (firmwareRevision) {
            const version = new TextDecoder().decode(firmwareRevision);

            firmware.textContent = `Firmware ${version}`;
            firmware.hidden = false;

            const update = await availableUpdate(version).catch(() => undefined);

            if (update === null) {
                firmware.textContent = `Firmware ${version}, up to date`;
            }

            updateAvailable = Boolean(update);
        }

        showDeviceButton();

        const level = await readValue(batteryLevelUuid);

        if (level) {
            showBattery(level);
        }

        await subscribe(batteryLevelUuid, showBattery);

        const status = await readValue(batteryLevelStatusUuid);

        if (status) {
            showBatteryStatus(status);
        }

        await subscribe(batteryLevelStatusUuid, showBatteryStatus);

        for (const card of cards) {
            await card.attach();
        }

        if (hasCharacteristic(flashRecordingUuid)) {
            await subscribe(flashDownloadUuid, receiveFlashDownload);
            await subscribe(flashRecordingUuid, showFlashState);
            showFlashState(await readValue(flashRecordingUuid));
        }
    } catch (error) {
        showDisconnected();

        if (error.name !== "NotFoundError") {
            showStatus(error.message, true);
        }
    }
});

function finishRecording() {
    if (!recorder.isRecording()) {
        return false;
    }

    recorder.stop();
    recorder.download();
    recordButton.textContent = "Start recording";
    recordButton.classList.remove("active");
    showRecordStatus();
    refreshFlashButtons();

    return true;
}

recordButton.addEventListener("click", async () => {
    if (recorder.isRecording()) {
        finishRecording();
        recordButton.disabled = true;
        await Promise.all(cards.map(card => card.stopRecording()));
        refreshFlashButtons();

        return;
    }

    if (!cards.some(card => card.canRecord())) {
        showStatus("No enabled sensor is available on this device", true);

        return;
    }

    recorder.start();
    recordButton.textContent = "Stop and download";
    recordButton.classList.add("active");
    refreshFlashButtons();
    recordButton.disabled = true;
    showRecordStatus();

    await Promise.all(cards.map(card => card.startRecording()));
    refreshFlashButtons();
});

// The device stops every sensor when a recording to flash stops.
flashRecordButton.addEventListener("click", async () => {
    flashRecordButton.disabled = true;

    try {
        if (flashState === flashStates.erasing || flashState === flashStates.recording) {
            await writeValue(flashRecordingUuid, Uint8Array.of(flashStates.idle));

            return;
        }

        if (!cards.some(card => card.canRecord())) {
            showStatus("No enabled sensor is available on this device", true);
            refreshFlashButtons();

            return;
        }

        await Promise.all(cards.map(card => card.startRecording()));
        await writeValue(flashRecordingUuid, Uint8Array.of(flashStates.erasing));
    } catch (error) {
        showStatus(error.message, true);
        refreshFlashButtons();
    }
});

flashDownloadButton.addEventListener("click", async () => {
    flashDownloadButton.disabled = true;
    flashDownload = [];
    flashDownloadBytes = 0;

    try {
        await writeValue(flashRecordingUuid, Uint8Array.of(flashStates.downloading));
    } catch (error) {
        showStatus(error.message, true);
        refreshFlashButtons();
    }
});

windowSelect.addEventListener("change", () => {
    localStorage.setItem("sensor-disc.chart-window", windowSelect.value);

    for (const card of cards) {
        card.setWindow(Number(windowSelect.value));
    }
});

function formatDuration(seconds) {
    const whole = Math.floor(seconds);
    const parts = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];

    return parts.map(part => String(part).padStart(2, "0")).join(":");
}

let rateStart = performance.now();
let rateBytes = 0;

function refreshLinkRate() {
    let bytes = 0;
    let lost = 0;

    for (const card of cards) {
        const statistics = card.statistics();

        bytes += statistics.bytes;
        lost += statistics.lost;
    }

    const now = performance.now();
    const elapsed = now - rateStart;

    if (elapsed < 1000) {
        return;
    }

    const rate = ((bytes - rateBytes) * 1000) / elapsed / 1024;

    rateBytes = bytes;
    rateStart = now;

    if (bytes === 0 && lost === 0) {
        linkRate.textContent = "";

        return;
    }

    linkRate.textContent = lost === 0
        ? `${rate.toFixed(1)} kB/s received`
        : `${rate.toFixed(1)} kB/s received · ${lost.toLocaleString()} samples lost`;

    linkRate.classList.toggle("lost", lost > 0);
}

function showRecordStatus() {
    const rows = recorder.rowCount().toLocaleString();

    if (recorder.isRecording()) {
        showStatus(`Recording ${formatDuration(recorder.elapsedSeconds())} · ${rows} rows`, false);

        return;
    }

    showStatus(rows === "0" ? "Not recording" : `Saved ${rows} rows`, false);
}

window.setInterval(() => {
    if (recorder.isRecording()) {
        showRecordStatus();
    }

    refreshLinkRate();
}, 1000);
