import { controlCsvValue, packetHeaderBytes, sensors, unpackPacket } from "./sensors.js";

// Sensors interleave, so rows arrive slightly out of order. Buffering twice the
// flush size and sorting before every flush restores a monotonic time column,
// as long as the disorder never exceeds one flush.
const bufferedRows = 8192;
const flushedRows = 4096;

// The device compresses each 16 kB of records into one LZ4 block.
const flashBlockBytes = 16384;

export function createRecorder() {
    const metadataColumns = [
        "sensor",
        "rate_Hz",
        "device_dropped_before",
        "total_lost_before",
    ];
    const columns = sensors.flatMap(sensor => [
        ...sensor.channels.map(channel => channel.column),
        ...sensor.controls.map(control => control.csvColumn),
    ]);

    const layouts = new Map();
    let offset = 0;

    for (const sensor of sensors) {
        const width = sensor.channels.length + sensor.controls.length;

        layouts.set(sensor.key, {
            lead: ",".repeat(offset),
            trail: ",".repeat(columns.length - offset - width),
            decimals: sensor.channels.map(channel => channel.decimals),
            controls: sensor.controls,
        });

        offset += width;
    }

    const header = ["local_time", ...metadataColumns, ...columns].join(",");

    let chunks = [];
    let buffer = [];
    let rows = 0;
    let recording = false;
    let startedAt = null;
    let utcOffsetMicroseconds = null;

    function flush(count) {
        if (count === 0) {
            return;
        }

        buffer.sort((first, second) => first.time - second.time);

        chunks.push(buffer.slice(0, count).map(entry => {
            const utcMicroseconds = Math.round(entry.time * 1e6) + utcOffsetMicroseconds;
            const utc = new Date(Math.floor(utcMicroseconds / 1000));
            const offsetMinutes = -utc.getTimezoneOffset();
            const local = new Date(utc.getTime() + offsetMinutes * 60000).toISOString().slice(0, 19);
            const fraction = String(((utcMicroseconds % 1e6) + 1e6) % 1e6).padStart(6, "0");
            const sign = offsetMinutes < 0 ? "-" : "+";
            const offsetHours = String(Math.floor(Math.abs(offsetMinutes) / 60)).padStart(2, "0");
            const offsetRemainder = String(Math.abs(offsetMinutes) % 60).padStart(2, "0");

            return `${local}.${fraction}${sign}${offsetHours}:${offsetRemainder},${entry.fields}`;
        }).join("\n") + "\n");
        buffer = buffer.slice(count);
    }

    return {
        isRecording() {
            return recording;
        },

        rowCount() {
            return rows;
        },

        elapsedSeconds() {
            return startedAt ? (Date.now() - startedAt) / 1000 : 0;
        },

        start(startedAtMilliseconds = Date.now(), sampleToUtcMicroseconds = null) {
            chunks = [];
            buffer = [];
            rows = 0;
            startedAt = startedAtMilliseconds;
            utcOffsetMicroseconds = sampleToUtcMicroseconds;
            recording = true;
        },

        stop() {
            recording = false;
            flush(buffer.length);
        },

        add(sensor, timeSeconds, values, config, loss) {
            if (!recording) {
                return;
            }

            if (utcOffsetMicroseconds === null) {
                utcOffsetMicroseconds = Date.now() * 1000 - Math.round(timeSeconds * 1e6);
            }

            const layout = layouts.get(sensor.key);
            const samples = values.map((value, index) =>
                Number.isFinite(value) ? value.toFixed(layout.decimals[index]) : ""
            );
            const settings = layout.controls.map(control =>
                controlCsvValue(control, config[control.byte])
            );
            const metadata = [
                sensor.key,
                sensor.rates[config[1]] ?? "",
                loss?.deviceDropped ?? "",
                loss?.totalLost ?? "",
            ];

            buffer.push({
                time: timeSeconds,
                fields: `${metadata.join(",")},${layout.lead}${[
                    ...samples,
                    ...settings,
                ].join(",")}${layout.trail}`,
            });

            rows++;

            if (buffer.length >= bufferedRows) {
                flush(flushedRows);
            }
        },

        download() {
            const stamp = new Date(startedAt ?? Date.now())
                .toISOString()
                .replace(/[:.]/g, "-")
                .slice(0, 19);

            const blob = new Blob([`${header}\n`, ...chunks], { type: "text/csv" });
            const link = document.createElement("a");

            link.href = URL.createObjectURL(blob);
            link.download = `sensor-disc-${stamp}.csv`;
            link.click();

            URL.revokeObjectURL(link.href);
        },
    };
}

// Decodes one LZ4 block, as specified in lz4_Block_format.md of the LZ4
// repository.
function decompressLz4Block(input, capacity) {
    const output = new Uint8Array(capacity);
    let inputOffset = 0;
    let outputOffset = 0;

    function readLength(length) {
        if (length !== 15) {
            return length;
        }

        let byte = 255;

        while (byte === 255) {
            if (inputOffset >= input.length) {
                throw new Error("An LZ4 block ends inside a length.");
            }

            byte = input[inputOffset++];
            length += byte;
        }

        return length;
    }

    while (inputOffset < input.length) {
        const token = input[inputOffset++];
        const literalLength = readLength(token >> 4);

        if (inputOffset + literalLength > input.length || outputOffset + literalLength > capacity) {
            throw new Error("An LZ4 block has literals past its end.");
        }

        output.set(input.subarray(inputOffset, inputOffset + literalLength), outputOffset);
        inputOffset += literalLength;
        outputOffset += literalLength;

        // The last sequence holds literals only
        if (inputOffset === input.length) {
            break;
        }

        if (inputOffset + 2 > input.length) {
            throw new Error("An LZ4 block ends inside a match offset.");
        }

        const matchOffset = input[inputOffset] | (input[inputOffset + 1] << 8);

        inputOffset += 2;

        const matchLength = readLength(token & 15) + 4;

        if (matchOffset === 0 || matchOffset > outputOffset || outputOffset + matchLength > capacity) {
            throw new Error("An LZ4 block has a match outside its output.");
        }

        for (let index = 0; index < matchLength; index++) {
            output[outputOffset] = output[outputOffset - matchOffset];
            outputOffset++;
        }
    }

    return output.slice(0, outputOffset);
}

// Builds a CSV recording from the flash contents, which are the recording
// header and then LZ4 blocks of sensor records. Empty flash gives an empty
// recording.
export function createFlashRecording(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const recorder = createRecorder();

    if (bytes.byteLength < 2 || view.getUint16(0, true) === 0xffff) {
        recorder.start();
        recorder.stop();

        return { recorder, deviceName: null, firmwareVersion: null, startedAt: null };
    }

    const headerLength = view.getUint16(0, true);

    if (headerLength > bytes.byteLength) {
        throw new Error("The flash recording ends inside its header.");
    }

    const header = new DataView(bytes.buffer, bytes.byteOffset, headerLength);
    const text = new TextDecoder();
    const utcStartMicroseconds = header.getUint32(2, true) + header.getUint32(6, true) * 4294967296;
    const deviceStartMicroseconds = header.getUint32(10, true) + header.getUint32(14, true) * 4294967296;
    let offset = 18;

    const deviceNameLength = header.getUint8(offset);
    const deviceName = text.decode(bytes.subarray(offset + 1, offset + 1 + deviceNameLength));

    offset += 1 + deviceNameLength;

    const firmwareVersionLength = header.getUint8(offset);
    const firmwareVersion = text.decode(
        bytes.subarray(offset + 1, offset + 1 + firmwareVersionLength)
    );

    offset += 1 + firmwareVersionLength;

    const sensorsById = new Map(
        sensors.map(sensor => [Number.parseInt(sensor.dataUuid.slice(4, 6), 16), sensor])
    );
    const configs = new Map();
    const sensorCount = header.getUint8(offset);

    offset += 1;

    for (let index = 0; index < sensorCount; index++) {
        const sensor = sensorsById.get(header.getUint8(offset));

        if (sensor) {
            configs.set(sensor, bytes.slice(offset + 1, offset + 7));
        }

        offset += 7;
    }

    if (offset > headerLength) {
        throw new Error("The flash recording header is longer than its stated length.");
    }

    const startedAt = utcStartMicroseconds === 0 ? Date.now() : utcStartMicroseconds / 1000;
    const packetEnds = new Map();

    recorder.start(startedAt, utcStartMicroseconds - deviceStartMicroseconds);
    offset = headerLength;

    while (offset + 2 <= bytes.byteLength) {
        const blockLength = view.getUint16(offset, true);

        if (blockLength === 0xffff || offset + 2 + blockLength > bytes.byteLength) {
            break;
        }

        const block = decompressLz4Block(
            bytes.subarray(offset + 2, offset + 2 + blockLength),
            flashBlockBytes
        );
        const records = new DataView(block.buffer);
        let recordOffset = 0;

        offset += 2 + blockLength;

        while (recordOffset < block.byteLength) {
            const sensorId = records.getUint8(recordOffset);
            const sensor = sensorsById.get(sensorId);

            if (!sensor) {
                throw new Error(`The flash recording has a record from unknown sensor ${sensorId}.`);
            }

            const channelCount = sensor.channels.length;
            const sampleCount = records.getUint8(recordOffset + 1);
            const packetLength = packetHeaderBytes + sampleCount * channelCount * 4;

            if (recordOffset + 2 + packetLength > block.byteLength) {
                throw new Error("A flash recording record runs past its block.");
            }

            const packetView = new DataView(block.buffer, recordOffset + 2, packetLength);
            const config = configs.get(sensor);

            recordOffset += 2 + packetLength;

            if (!config) {
                continue;
            }

            const packet = unpackPacket(sensor, packetView, config, packetEnds.get(sensor) ?? null);

            if (!packet) {
                continue;
            }

            packetEnds.set(sensor, packet.endMicroseconds);

            const values = new Array(channelCount);

            for (let sample = 0; sample < packet.sampleCount; sample++) {
                for (let channel = 0; channel < channelCount; channel++) {
                    values[channel] = packetView.getFloat32(
                        packetHeaderBytes + (sample * channelCount + channel) * 4,
                        true
                    );
                }

                recorder.add(
                    sensor,
                    (packet.startMicroseconds + sample * packet.intervalMicroseconds) / 1e6,
                    values,
                    config,
                    sample === 0
                        ? { deviceDropped: packet.reportedDropped, totalLost: packet.totalLost }
                        : null
                );
            }
        }
    }

    recorder.stop();

    return { recorder, deviceName, firmwareVersion, startedAt };
}
