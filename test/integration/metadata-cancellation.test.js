const { describe, beforeEach, afterEach, it, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");

describe("Roslyn metadata request lifetime", () => {
  let server, controller;
  const version = "5.0.0";
  const response = (data) => ({ ok: true, json: async () => data });
  function deferred() {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  beforeEach(async () => {
    await lumine.packages.activatePackage("ide-roslyn");
    server = require("../../lib/server");
    controller = new AbortController();
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("ide-roslyn");
    await lumine.packages.deactivatePackage("ide");
  });
  it("does not fetch for an already cancelled API", async (t) => {
    const fetch = t.mock.method(
      global,
      "fetch",
      (
        (value) => async () =>
          value
      )(response({ versions: [version] })),
    );
    controller.abort(new Error("cancelled lookup"));
    await assert.rejects(server.latestServerVersion({ signal: controller.signal }), {
      message: "cancelled lookup",
    });
    assert.equal(fetch.mock.callCount(), 0);
  });
  it("rejects a fetch completing after cancellation", async (t) => {
    const held = deferred();
    t.mock.method(
      global,
      "fetch",
      (
        (value) => () =>
          value
      )(held.promise),
    );
    const pending = server.latestServerVersion({ signal: controller.signal });
    controller.abort(new Error("cancelled fetch"));
    held.resolve(response({ versions: [version] }));
    await assert.rejects(pending, { message: "cancelled fetch" });
  });
  it("rejects a JSON body completing after cancellation", async (t) => {
    const held = deferred();
    let reading = false;
    t.mock.method(
      global,
      "fetch",
      (
        (value) => async () =>
          value
      )({
        ok: true,
        json() {
          reading = true;
          return held.promise;
        },
      }),
    );
    const pending = server.latestServerVersion({ signal: controller.signal });
    await conditionPromise(() => reading);
    controller.abort(new Error("cancelled body"));
    held.resolve({ versions: [version] });
    await assert.rejects(pending, { message: "cancelled body" });
  });
  it("keeps the 30-second deadline through body parsing", async (t) => {
    const timeout = new AbortController(),
      held = deferred();
    let reading = false;
    const deadline = t.mock.method(
      AbortSignal,
      "timeout",
      (
        (value) => () =>
          value
      )(timeout.signal),
    );
    t.mock.method(
      global,
      "fetch",
      (
        (value) => async () =>
          value
      )({
        ok: true,
        json() {
          reading = true;
          return held.promise;
        },
      }),
    );
    const pending = server.latestServerVersion({ signal: controller.signal });
    await conditionPromise(() => reading);
    timeout.abort(new Error("metadata deadline"));
    held.resolve({ versions: [version] });
    await assert.rejects(pending, { message: "metadata deadline" });
    assert.deepEqual(
      deadline.mock.calls.map((call) => call.arguments),
      [[30000]],
    );
  });
  it("preserves current network, HTTP and provenance failures", async (t) => {
    const fetch = t.mock.method(
      global,
      "fetch",
      (
        (value) => async () =>
          value
      )({ ok: false, status: 503 }),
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
    const held = deferred();
    let reading = false,
      calls = 0;
    t.mock.method(global, "fetch", async () =>
      ++calls === 1
        ? response({ catalogEntry: "https://api.nuget.org/catalog.json" })
        : {
            ok: true,
            json() {
              reading = true;
              return held.promise;
            },
          },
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
    await conditionPromise(() => reading);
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
  for (const mode of ["caller cancellation", "adapter withdrawal"]) {
    it(`cancels real ManagedServers transport on ${mode}`, async (t) => {
      await lumine.packages.deactivatePackage("ide-roslyn");
      const ide = (await lumine.packages.activatePackage("ide")).mainModule;
      await lumine.packages.activatePackage("ide-roslyn");
      const managed = ide.ensureManagedServers(),
        held = deferred();
      let signal;
      t.mock.method(global, "fetch", (_url, options) => {
        signal = options.signal;
        return held.promise;
      });
      const pending = managed.latestVersion(managed.adapterFor("ide-roslyn"), {
        force: true,
        signal: controller.signal,
      });
      await conditionPromise(() => signal);
      if (mode === "caller cancellation") controller.abort();
      else await lumine.packages.deactivatePackage("ide-roslyn");
      await assert.rejects(pending);
      assert.equal(signal.aborted, true);
      held.resolve(response({ versions: [version] }));
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
      assert.equal(managed.latest.has("ide-roslyn"), false);
    });
  }
});
