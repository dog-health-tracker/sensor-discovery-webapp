import { connectFirmwareLoader, subscribe, writeValueWithoutResponse } from "./bluetooth.js";
import { firmwareUpdateUuid } from "./sensors.js";
import { decode } from "./vendor/cbor-x/decode.js";
import { Encoder } from "./vendor/cbor-x/encode.js";

const encoder = new Encoder({ useRecords: false, tagUint8Array: false, variableMapSize: true });

// The web app cannot read the ATT MTU, so each image upload request stays
// under 182 bytes to fit one write at an MTU of 185.
const uploadChunkBytes = 128;

export async function availableUpdate(deviceVersion) {
    const response = await fetch("firmware/version.txt", { cache: "no-cache" });

    if (!response.ok) {
        throw new Error(`The firmware release version could not be fetched: ${response.status}`);
    }

    const releaseVersion = (await response.text()).trim();

    return releaseVersion > deviceVersion ? releaseVersion : null;
}

async function openRequests(startNotifications, write) {
    let answer = null;
    let sequence = 0;

    await startNotifications(view => answer?.(view));

    return async (group, command, payload) => {
        sequence = (sequence + 1) % 256;

        const body = encoder.encode(payload);
        const message = new Uint8Array(8 + body.length);
        const header = new DataView(message.buffer);

        header.setUint8(0, 2);
        header.setUint16(2, body.length);
        header.setUint16(4, group);
        header.setUint8(6, sequence);
        header.setUint8(7, command);
        message.set(body, 8);

        let timeout = null;
        const response = new Promise((resolve, reject) => {
            answer = resolve;
            timeout = setTimeout(
                () => reject(new Error("The Sensor Disc did not answer the firmware update request.")),
                5000
            );
        });

        await write(message);

        const view = await response.finally(() => clearTimeout(timeout));

        if (
            view.byteLength < 8 ||
            (view.getUint8(0) & 7) !== 3 ||
            view.getUint16(2) !== view.byteLength - 8 ||
            view.getUint8(6) !== sequence
        ) {
            throw new Error("The Sensor Disc sent a malformed firmware update response.");
        }

        const result = decode(new Uint8Array(view.buffer, view.byteOffset + 8, view.byteLength - 8));

        if (result.rc) {
            throw new Error(`The Sensor Disc refused the firmware update request with code ${result.rc}.`);
        }

        return result;
    };
}

export async function fetchFirmwareImage() {
    const response = await fetch("firmware/dog-health-sensor-discovery.signed.bin", {
        cache: "no-cache",
    });

    if (!response.ok) {
        throw new Error(`The firmware release could not be fetched: ${response.status}`);
    }

    return new Uint8Array(await response.arrayBuffer());
}

export async function restartIntoFirmwareLoader() {
    const request = await openRequests(
        async listener => {
            if (!(await subscribe(firmwareUpdateUuid, listener))) {
                throw new Error("This Sensor Disc has no firmware update service.");
            }
        },
        bytes => writeValueWithoutResponse(firmwareUpdateUuid, bytes)
    );

    await request(0, 5, {});
}

export async function installFirmware(image, showProgress) {
    const characteristic = await connectFirmwareLoader();

    const request = await openRequests(
        async listener => {
            characteristic.addEventListener("characteristicvaluechanged", event =>
                listener(event.target.value)
            );
            await characteristic.startNotifications();
        },
        bytes => characteristic.writeValueWithoutResponse(bytes)
    );

    let offset = 0;

    while (offset < image.length) {
        const data = image.subarray(offset, offset + uploadChunkBytes);
        const payload = offset === 0
            ? { image: 0, len: image.length, off: 0, data }
            : { off: offset, data };

        const response = await request(1, 1, payload);

        if (!Number.isInteger(response.off) || response.off <= offset || response.off > image.length) {
            throw new Error(`The Sensor Disc answered the upload with offset ${response.off}.`);
        }

        offset = response.off;
        showProgress(Math.floor((100 * offset) / image.length));
    }

    await request(0, 5, {});
}
