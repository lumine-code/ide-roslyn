const { describe, mock, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { resolutionContext, findOnPath } = require("../../spec/helpers/server-resolution");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { removeProject } = require("../../spec/helpers/project");

describe("ide-roslyn adapter and NuGet management", () => {
  let main, server, adapter, edge, changed, scratch, resolver;
  const configure = (name, value) => {
    changed.add(name);
    lumine.config.set(`ide-roslyn.${name}`, value);
  };
  const register = () => {
    edge = main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return { dispose: mock.fn() };
      },
      reportMissingServer: mock.fn(),
    });
  };
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("ide-roslyn")).mainModule;
    server = require("../../lib/server");
    changed = new Set();
    scratch = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ide-roslyn-unit-"));
    resolver = resolutionContext().resolver;
    register();
  });
  afterEach(async () => {
    edge?.dispose();
    for (const key of changed) lumine.config.unset(`ide-roslyn.${key}`);
    await lumine.packages.deactivatePackage("ide-roslyn");
    await removeProject(scratch);
  });
  it("returns the provider edge disposable and registers the C# grammar", () => {
    assert.equal(edge.dispose.mock.callCount(), 0);
    assert.equal(adapter.id, "ide-roslyn");
    assert.deepEqual(adapter.grammarScopes, ["source.cs"]);
    assert.equal(adapter.languageId, "csharp");
    assert.equal(adapter.sessionScope, "project-root");
    assert.equal(adapter.installServer, server.installServer);
    assert.equal(adapter.managedServer, undefined);
    assert.deepEqual(adapter.restartKeyPaths, ["ide-roslyn.serverPath", "ide-roslyn.dotnetPath"]);
  });
  it("owns one useful tip and independent provider edges", () => {
    const first = { dispose: mock.fn() },
      second = { dispose: mock.fn() };
    assert.equal(main.consumeIde({ registerAdapter: () => first }), first);
    assert.equal(main.consumeIde({ registerAdapter: () => second }), second);
    first.dispose();
    assert.equal(second.dispose.mock.callCount(), 0);
    assert.equal(main.provideBackgroundTips().packageName, "ide-roslyn");
    assert.equal(main.provideBackgroundTips().tips.length, 1);
  });
  it("reacquires the current generation after awaited unload and reload", async () => {
    const previous = main;
    edge.dispose();
    await lumine.packages.deactivatePackage("ide-roslyn");
    await lumine.packages.unloadPackage("ide-roslyn");
    lumine.packages.loadPackage("ide-roslyn");
    main = (await lumine.packages.activatePackage("ide-roslyn")).mainModule;
    server = require("../../lib/server");
    register();
    assert.notEqual(main, previous);
    assert.equal(adapter.installServer, server.installServer);
  });
  it("preserves Roslyn defaults and reads only supported option sections", () => {
    assert.deepEqual(adapter.getSettings(), {});
    assert.equal(
      adapter.getWorkspaceConfiguration(
        "csharp|inlay_hints.dotnet_enable_inlay_hints_for_parameters",
      ),
      undefined,
    );
    assert.equal(adapter.getWorkspaceConfiguration("editor"), undefined);
    assert.equal(adapter.getWorkspaceConfiguration("constructor"), undefined);
    assert.equal(adapter.getWorkspaceConfiguration("__proto__"), undefined);
    configure("parameterHints", "enabled");
    configure("typeHints", "disabled");
    assert.equal(
      adapter.getWorkspaceConfiguration(
        "csharp|inlay_hints.dotnet_enable_inlay_hints_for_parameters",
      ),
      true,
    );
    assert.equal(
      adapter.getWorkspaceConfiguration("csharp|inlay_hints.csharp_enable_inlay_hints_for_types"),
      false,
    );
    assert.equal(
      adapter.getWorkspaceConfiguration(
        "visual_basic|inlay_hints.dotnet_enable_inlay_hints_for_parameters",
      ),
      undefined,
    );
  });
  it("does not expose code lenses that require unavailable client commands", () => {
    assert.equal(adapter.isFeatureAvailable("codeLens"), false);
    assert.equal(adapter.isFeatureAvailable("typeHierarchy"), true);
    assert.equal(
      require("../../package.json").configSchema.features.properties.codeLens,
      undefined,
    );
  });
  it("reports missing servers through the client", async (t) => {
    const missing = mock.fn();
    main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return edge;
      },
      reportMissingServer: missing,
    });
    t.mock.method(server, "resolveServer", async () => null);
    assert.equal(await adapter.resolveServer({ rootPath: scratch }), null);
    assert.equal(missing.mock.calls[0].arguments[0], "ide-roslyn");
    assert.ok(missing.mock.calls[0].arguments[1].description.includes(".NET 10 SDK"));
  });
  const validRuntime = (t) =>
    t.mock.method(server, "run", async (_command, args) =>
      args[0] === "--list-runtimes"
        ? "Microsoft.NETCore.App 10.0.12 [runtime]\n"
        : "10.0.401 [sdk]\n",
    );
  it("uses an explicit executable without reading a corrupt managed installation", async (t) => {
    validRuntime(t);
    t.mock.method(resolver, "select");
    const previous = process.env.DOTNET_ROOT;
    const getManagedServer = mock.fn(() => {
      throw new Error("Corrupt managed record");
    });
    const launch = await server.resolveServer(resolutionContext({ getManagedServer, resolver }), {
      serverPath: process.execPath,
      dotnetPath: process.execPath,
    });
    assert.equal(launch.command, process.execPath);
    assert.deepEqual(launch.args, ["--stdio", "--autoLoadProjects", "--telemetryLevel", "off"]);
    assert.equal(launch.env.DOTNET_HOST_PATH, process.execPath);
    assert.equal(process.env.DOTNET_ROOT, previous);
    assert.equal(resolver.select.mock.callCount(), 2);
    assert.equal(getManagedServer.mock.callCount(), 0);
    await assert.rejects(
      server.resolveServer(resolutionContext({ getManagedServer, resolver }), {
        dotnetPath: process.execPath,
      }),
      { message: "Corrupt managed record" },
    );
  });
  it("launches the managed DLL with the selected dotnet runtime", async (t) => {
    const modulePath = path.join(scratch, "roslyn.dll");
    fs.writeFileSync(modulePath, "fixture");
    validRuntime(t);
    t.mock.method(resolver, "select");
    const launch = await server.resolveServer(
      resolutionContext({ managedServer: { modulePath, version: "5.12.0-1.26475.2" }, resolver }),
      { serverPath: "", dotnetPath: process.execPath },
    );
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.args[0], modulePath);
    assert.equal(launch.version, "5.12.0-1.26475.2");
    assert.equal(resolver.select.mock.callCount(), 2);
  });
  it("discovers PATH only after explicit and managed settings are absent", async (t) => {
    validRuntime(t);
    const select = resolver.select;
    t.mock.method(resolver, "select", (options) =>
      select({ ...options, names: [], candidates: [process.execPath] }),
    );
    assert.equal(
      (
        await server.resolveServer(resolutionContext({ managedServer: null, resolver }), {
          serverPath: "",
          dotnetPath: "",
        })
      ).command,
      process.execPath,
    );
    assert.deepEqual(resolver.select.mock.calls[0].arguments[0].names, ["roslyn-language-server"]);
    assert.deepEqual(resolver.select.mock.calls[1].arguments[0].names, ["dotnet"]);
  });
  it("returns null for no server and never replaces an invalid explicit path", async (t) => {
    resolver = resolutionContext({ environment: { PATH: "" } }).resolver;
    t.mock.method(resolver, "select");
    assert.equal(
      await server.resolveServer(resolutionContext({ managedServer: null, resolver }), {
        serverPath: "",
        dotnetPath: process.execPath,
      }),
      null,
    );
    await assert.rejects(
      server.resolveServer(
        resolutionContext({ managedServer: { binaryPath: process.execPath }, resolver }),
        { serverPath: path.join(scratch, "absent.dll"), dotnetPath: process.execPath },
      ),
    );
    assert.equal(resolver.select.mock.callCount(), 2);
  });
  it("explains missing runtime and SDK requirements before launching", async (t) => {
    t.mock.method(server, "run", async () => "Microsoft.NETCore.App 8.0.30 [runtime]");
    await assert.rejects(
      server.resolveServer(resolutionContext({ managedServer: null, resolver }), {
        serverPath: process.execPath,
        dotnetPath: process.execPath,
      }),
      { message: /\.NET 10 runtime/ },
    );
    server.run.mock.mockImplementation(async (_command, args) =>
      args[0] === "--list-runtimes" ? "Microsoft.NETCore.App 10.0.12 [runtime]" : "",
    );
    await assert.rejects(
      server.resolveServer(resolutionContext({ managedServer: null, resolver }), {
        serverPath: process.execPath,
        dotnetPath: process.execPath,
      }),
      { message: /installed .NET SDK/ },
    );
  });
  it("continues past an older discovered dotnet host to a supported SDK", async (t) => {
    const folders = ["old-dotnet", "supported-dotnet"].map((name) => path.join(scratch, name));
    const native = process.platform === "win32" ? "dotnet.exe" : "dotnet";
    for (const folder of folders) {
      fs.mkdirSync(folder);
      fs.copyFileSync(process.execPath, path.join(folder, native));
      fs.chmodSync(path.join(folder, native), 0o755);
    }
    t.mock.method(server, "run", async (command, args) =>
      args[0] === "--list-runtimes"
        ? `Microsoft.NETCore.App ${command.startsWith(folders[0]) ? "8.0.30" : "10.0.12"} [runtime]\n`
        : "10.0.401 [sdk]\n",
    );
    const context = resolutionContext({ environment: { PATH: folders.join(path.delimiter) } });
    const launch = await server.resolveServer(context, { serverPath: process.execPath });
    assert.equal(launch.env.DOTNET_HOST_PATH, path.join(folders[1], native));
    await assert.rejects(
      server.resolveServer(context, {
        serverPath: process.execPath,
        dotnetPath: path.join(folders[0], native),
      }),
      { message: /\.NET 10 runtime/ },
    );
  });
  it("derives the runtime root from the real dotnet host and rejects directories", async (t) => {
    validRuntime(t);
    const canonical = await fs.promises.realpath(process.execPath);
    const link = path.join(scratch, process.platform === "win32" ? "dotnet.exe" : "dotnet");
    fs.copyFileSync(process.execPath, link);
    // Test canonical host selection without requiring Windows symlink privileges.
    t.mock.method(fs.promises, "realpath", async (file) => (file === link ? canonical : file));
    t.mock.method(fs.promises, "access", async () => {});
    const modulePath = path.join(scratch, "roslyn.dll");
    fs.writeFileSync(modulePath, "fixture");
    const launch = await server.resolveServer(
      resolutionContext({ managedServer: null, resolver }),
      { serverPath: modulePath, dotnetPath: link },
    );
    assert.equal(launch.command, canonical);
    assert.equal(launch.env.DOTNET_ROOT, path.dirname(canonical));
    await assert.rejects(
      server.resolveServer(resolutionContext({ managedServer: null, resolver }), {
        serverPath: scratch,
        dotnetPath: process.execPath,
      }),
      { message: /must name a file/ },
    );
  });
  it("finds executable files and ignores missing candidates", async () => {
    const name = path.basename(process.execPath, path.extname(process.execPath));
    assert.equal(
      await findOnPath(name, { PATH: path.dirname(process.execPath) }),
      process.execPath,
    );
    assert.equal(await findOnPath("absent-roslyn", { PATH: scratch }), null);
  });
  it("launches the chosen official tool's adjacent engine instead of its relay", async (t) => {
    const relay = path.join(scratch, "roslyn-language-server.dll");
    const engine = path.join(scratch, "Microsoft.CodeAnalysis.LanguageServer.dll");
    fs.writeFileSync(relay, "relay");
    fs.writeFileSync(engine, "engine");
    validRuntime(t);
    const launch = await server.resolveServer(
      resolutionContext({ managedServer: { modulePath: "/other/engine.dll" }, resolver }),
      { serverPath: relay, dotnetPath: process.execPath },
    );
    assert.equal(launch.args[0], engine);
  });
  it("resolves a unique .NET tool payload and refuses to guess between versions", async () => {
    const shim = path.join(
      scratch,
      process.platform === "win32" ? "roslyn-language-server.exe" : "roslyn-language-server",
    );
    fs.writeFileSync(shim, "shim");
    const payload = path.join(scratch, ".store", server.packageFor().name);
    const engine = (version) =>
      path.join(
        payload,
        version,
        "tools",
        "net10.0",
        server.packageFor().target,
        "Microsoft.CodeAnalysis.LanguageServer.dll",
      );
    fs.mkdirSync(path.dirname(engine("5.12.0-1.26475.2")), { recursive: true });
    fs.writeFileSync(engine("5.12.0-1.26475.2"), "engine");
    assert.equal(await server.engineFor(shim), engine("5.12.0-1.26475.2"));
    fs.mkdirSync(path.dirname(engine("5.11.0-1.26380.4")), { recursive: true });
    fs.writeFileSync(engine("5.11.0-1.26380.4"), "older engine");
    await assert.rejects(server.engineFor(shim), { message: /Several Roslyn tool versions/ });
  });
  it("reads the SDK Windows shim's exact target without running it or choosing a newer version", async () => {
    const shim = path.join(scratch, "roslyn-language-server.cmd");
    const relative = `.store/roslyn-language-server/5.11.0-1.26380.4/${server.packageFor().name}/5.11.0-1.26380.4/tools/net10.0/${server.packageFor().target}/roslyn-language-server.exe`;
    const engine = path.join(
      scratch,
      path.dirname(relative),
      "Microsoft.CodeAnalysis.LanguageServer.dll",
    );
    fs.mkdirSync(path.dirname(engine), { recursive: true });
    fs.writeFileSync(engine, "selected engine");
    fs.writeFileSync(shim, `@echo off\r\n"%~dp0${relative.replaceAll("/", "\\")}" %*\r\n`);
    const newer = engine.replaceAll("5.11.0-1.26380.4", "5.12.0-1.26475.2");
    fs.mkdirSync(path.dirname(newer), { recursive: true });
    fs.writeFileSync(newer, "newer engine");
    assert.equal(await server.engineFor(shim), engine);
    fs.writeFileSync(shim, "echo custom script\n");
    await assert.rejects(server.engineFor(shim), { message: /Several Roslyn tool versions/ });
  });
  it("selects the exact official package for six supported platforms", () => {
    for (const [platform, target] of [
      ["win32", "win"],
      ["linux", "linux"],
      ["darwin", "osx"],
    ])
      for (const arch of ["x64", "arm64"])
        assert.deepEqual(server.packageFor(platform, arch), {
          name: `roslyn-language-server.${target}-${arch}`,
          target: `${target}-${arch}`,
        });
    assert.throws(() => server.packageFor("linux", "ia32"), { message: /no supported build/ });
  });
  it("reads the newest NuGet version and rejects malformed metadata", async (t) => {
    t.mock.method(
      server,
      "fetchJson",
      (
        (value) => async () =>
          value
      )({
        versions: ["5.11.0-1.26380.4", "5.12.0-1.26475.2"],
      }),
    );
    assert.equal(await server.latestServerVersion(), "5.12.0-1.26475.2");
    server.fetchJson.mock.mockImplementation(
      (
        (value) => async () =>
          value
      )({ versions: [] }),
    );
    await assert.rejects(server.latestServerVersion(), { message: /no valid Roslyn version/ });
    await assert.rejects(
      server.installServer({ storagePath: scratch, version: "../escape", api: {} }),
      { message: /Invalid Roslyn/ },
    );
  });
  const metadata = () => ({
    id: server.packageFor().name,
    version: "5.12.0-1.26475.2",
    packageHashAlgorithm: "SHA512",
    packageHash: Buffer.alloc(64, 5).toString("base64"),
    licenseExpression: "MIT",
    repository: {
      url: "https://github.com/dotnet/roslyn",
      commit: "5b9ef758c8925995cc1edd3242727e34a71bcd7d",
    },
  });
  it("uses official catalog SHA512 provenance and preserves the full platform payload", async (t) => {
    t.mock.method(server, "fetchJson", async (url) =>
      url.includes("registration")
        ? { catalogEntry: "https://api.nuget.org/v3/catalog0/fixture.json" }
        : metadata(),
    );
    const api = {
      setServerInstallationStatus: mock.fn(),
      downloadFile: mock.fn(async (_url, directory) => {
        const payload = path.join(directory, "tools", "net10.0", server.packageFor().target);
        fs.mkdirSync(payload, { recursive: true });
        fs.writeFileSync(
          path.join(payload, "Microsoft.CodeAnalysis.LanguageServer.dll"),
          "fixture",
        );
      }),
      makeFileExecutable: mock.fn(async () => {}),
    };
    const installed = await server.installServer({
      storagePath: scratch,
      version: "5.12.0-1.26475.2",
      api,
    });
    assert.equal(installed.checksum, `sha512:${Buffer.alloc(64, 5).toString("hex")}`);
    assert.equal(installed.source, "nuget");
    assert.equal(installed.commit, metadata().repository.commit);
    assert.deepEqual(api.downloadFile.mock.calls[0].arguments[2], {
      type: "zip",
      digest: installed.checksum,
    });
    assert.equal(
      installed.module,
      path.join(
        "tools",
        "net10.0",
        server.packageFor().target,
        "Microsoft.CodeAnalysis.LanguageServer.dll",
      ),
    );
    assert.notEqual(api.makeFileExecutable.mock.callCount(), 0);
  });
  it("refuses unverified or foreign packages before downloading", async (t) => {
    let response = metadata();
    t.mock.method(server, "fetchJson", async (url) =>
      url.includes("registration")
        ? { catalogEntry: "https://api.nuget.org/v3/catalog0/fixture.json" }
        : response,
    );
    const api = { setServerInstallationStatus() {}, downloadFile: mock.fn() };
    for (const override of [
      { packageHash: "" },
      { packageHashAlgorithm: "SHA256" },
      { id: "foreign-package" },
      { licenseExpression: "Proprietary" },
      { repository: { url: "https://example.org" } },
    ]) {
      response = { ...metadata(), ...override };
      await assert.rejects(
        server.installServer({ storagePath: scratch, version: "5.12.0-1.26475.2", api }),
        { message: /invalid Roslyn provenance/ },
      );
    }
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });
  it("rejects foreign metadata URLs and unsafe fixture cleanup", async () => {
    await assert.rejects(server.fetchJson("https://example.org/foreign.json"), {
      message: /Unexpected NuGet/,
    });
    assert.throws(() => removeProject(os.tmpdir()), { message: /Refusing to remove/ });
  });
});
