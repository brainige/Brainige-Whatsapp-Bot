"use strict";

const assert = require("assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { once } = require("events");

function versionAtLeast(actual, minimum) {
    const left = actual.split(".").map((part) => Number(part));
    const right = minimum.split(".").map((part) => Number(part));
    for (let index = 0; index < right.length; index += 1) {
        const difference = (left[index] || 0) - right[index];
        if (difference !== 0) return difference > 0;
    }
    return true;
}

const checks = [];
function test(name, run) {
    checks.push({ name, run });
}

test("sharp is patched and performs a real native image operation", async () => {
    const sharp = require("sharp");
    const version = sharp.versions.sharp;
    assert.equal(versionAtLeast(version, "0.35.5"), true, `sharp ${version} is still vulnerable`);
    const png = await sharp(Buffer.from([255, 0, 0, 255]), {
        raw: { width: 1, height: 1, channels: 4 },
    })
        .png()
        .toBuffer();
    const metadata = await sharp(png).metadata();
    assert.equal(metadata.width, 1);
    assert.equal(metadata.height, 1);
    assert.equal(metadata.format, "png");
});

test("Transformers imports with the patched native image dependency", async () => {
    const transformers = require("@xenova/transformers");
    assert.equal(typeof transformers.pipeline, "function");
});

test("protobufjs is patched and ONNX still encodes and decodes a model", async () => {
    const version = require("protobufjs/package.json").version;
    assert.equal(versionAtLeast(version, "7.6.6"), true, `protobufjs ${version} is still vulnerable`);
    const imported = require("onnx-proto");
    const onnx = imported.onnx || imported;
    const model = onnx.ModelProto.create({ irVersion: 8, producerName: "ci-runtime-check" });
    const bytes = onnx.ModelProto.encode(model).finish();
    const decoded = onnx.ModelProto.decode(bytes);
    assert.equal(decoded.producerName, "ci-runtime-check");
    assert.equal(Number(decoded.irVersion), 8);
});

test("onnxruntime-node executes a tiny real ONNX graph", async () => {
    const imported = require("onnx-proto");
    const onnx = imported.onnx || imported;
    const ort = require("onnxruntime-node");
    const tensorType = (name) => ({
        name,
        type: { tensorType: { elemType: 1, shape: { dim: [{ dimValue: 1 }] } } },
    });
    const model = onnx.ModelProto.create({
        irVersion: 8,
        producerName: "ci-runtime-check",
        opsetImport: [{ domain: "", version: 13 }],
        graph: {
            name: "add-check",
            node: [{ input: ["left", "right"], output: ["sum"], opType: "Add" }],
            input: [tensorType("left"), tensorType("right")],
            output: [tensorType("sum")],
        },
    });
    const session = await ort.InferenceSession.create(onnx.ModelProto.encode(model).finish());
    const results = await session.run({
        left: new ort.Tensor("float32", new Float32Array([2]), [1]),
        right: new ort.Tensor("float32", new Float32Array([3]), [1]),
    });
    assert.equal(results.sum.data[0], 5);
});

test("Puppeteer BiDi keeps its Zod 3 parser error contract", async () => {
    const puppeteerEntry = require.resolve("puppeteer");
    const parserPath = require.resolve("chromium-bidi/lib/cjs/protocol-parser/protocol-parser.js", {
        paths: [path.dirname(puppeteerEntry)],
    });
    const parser = require(parserPath);
    const { z } = require(require.resolve("zod", { paths: [path.dirname(parserPath)] }));
    const schema = z.object({ required: z.string() });
    assert.throws(
        () => parser.parseObject({}, schema),
        (error) => error.constructor.name === "InvalidArgumentException",
    );
});

test("unzipper is patched and reads a real ZIP entry", async () => {
    const version = require("unzipper/package.json").version;
    assert.equal(versionAtLeast(version, "0.12.5"), true, `unzipper ${version} is still vulnerable`);
    const archiver = require("archiver");
    const unzipper = require("unzipper");
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-zip-check-"));
    try {
        const archivePath = path.join(temporary, "probe.zip");
        const output = fs.createWriteStream(archivePath);
        const archive = archiver("zip", { zlib: { level: 0 } });
        archive.pipe(output);
        archive.append("runtime-check", { name: "probe.txt" });
        await archive.finalize();
        await once(output, "close");
        const directory = await unzipper.Open.file(archivePath);
        const entry = directory.files.find((file) => file.path === "probe.txt");
        assert.ok(entry, "probe.txt was not found in the ZIP");
        assert.equal((await entry.buffer()).toString("utf8"), "runtime-check");
    } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
    }
});

let passed = 0;
let failed = 0;
async function main() {
    for (const { name, run } of checks) {
        try {
            await run();
            passed += 1;
            console.log(`ok ${passed + failed} - ${name}`);
        } catch (error) {
            failed += 1;
            console.error(`not ok ${passed + failed} - ${name}: ${error.stack || error.message}`);
        }
    }
    console.log(`\nRUNTIME DEPENDENCY TEST: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
