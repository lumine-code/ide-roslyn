const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { holdBody, verifyMetadataCancellation } = require(
  path.join(lumine.packages.resolvePackagePath("ide"), "spec", "helpers", "metadata-requests"),
);

describe("Roslyn metadata request lifetime", () => {
  let server, controller;
  const version = "5.0.0";
  const response = (data) => ({ ok: true, json: async () => data });
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-roslyn");
    server = require("../../lib/server");
    controller = new AbortController();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-roslyn");
    await lumine.packages.deactivatePackage("ide");
  });

  verifyMetadataCancellation({
    packageName: "ide-roslyn",
    lookup: (signal) => server.latestServerVersion({ signal }),
    reader: "json",
    body: { versions: [version] },
  });

  it("preserves current network, HTTP and provenance failures", async (t) => {
    const fetch = t.mock.method(
      global,
      "fetch",
      globalThis.mockResult.async({ ok: false, status: 503 }),
    );
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: /HTTP 503/,
    });
    fetch.mock.mockImplementation(
      ((error) => async () => {
        throw error;
      })(new Error("network offline")),
    );
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: "network offline",
    });
    await assert.rejects(
      server.fetchJson("https://example.com/metadata", { signal: controller.signal }),
      { message: /Unexpected NuGet/ },
    );
  });

  it("does not download after catalog body cancellation", async (t) => {
    const held = holdBody("json");
    let calls = 0;
    t.mock.method(global, "fetch", async () =>
      ++calls === 1
        ? response({ catalogEntry: "https://api.nuget.org/catalog.json" })
        : held.response,
    );
    t.mock.method(fs.promises, "access", async () => {});
    const api = {
      signal: controller.signal,
      setServerInstallationStatus() {},
      downloadFile: mock.fn(async () => {}),
      makeFileExecutable: mock.fn(async () => {}),
    };
    const pending = server.installServer({
      version,
      api,
      storagePath: path.join(lumine.getConfigDirPath(), "unused-roslyn-stage"),
    });
    await held.reading;
    controller.abort(new Error("cancelled catalog"));
    held.resolve({
      id: server.packageFor().name,
      version,
      packageHash: Buffer.alloc(64, 1).toString("base64"),
      packageHashAlgorithm: "SHA512",
      licenseExpression: "MIT",
      repository: { url: "https://github.com/dotnet/roslyn", commit: "a".repeat(40) },
    });
    await assert.rejects(pending, { message: "cancelled catalog" });
    assert.equal(api.downloadFile.mock.callCount(), 0);
    assert.equal(api.makeFileExecutable.mock.callCount(), 0);
  });
});
