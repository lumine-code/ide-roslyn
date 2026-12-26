const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, prepareProject, removeProject } = require("../../spec/helpers/project");
const { exerciseServer } = require("../../spec/helpers/exercise-server");
const { resolveLiveEnvironment } = require("../../spec/helpers/environment");

describe("ide-roslyn real Roslyn protocol", () => {
  let serverPath, dotnetPath, rootPath, client, edge, main, managed, manager;
  before(
    async () => {
      ({ serverPath, dotnetPath } = await resolveLiveEnvironment());
    },
    { timeout: 180000 },
  );

  beforeEach(
    async () => {
      if (!serverPath || !dotnetPath) return;

      rootPath = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "ide-roslyn-live-"));
      main = (await lumine.packages.activatePackage("ide-roslyn")).mainModule;
      for (const [key, value] of Object.entries({
        serverPath,
        dotnetPath,
        parameterHints: "enabled",
        typeHints: "enabled",
      }))
        lumine.config.set(`ide-roslyn.${key}`, value);
      edge = main.consumeIde({
        registerAdapter(adapter) {
          client = new LiveLspClient(adapter, rootPath);
          return { dispose() {} };
        },
        reportMissingServer() {},
      });
    },
    { timeout: 180000 },
  );
  afterEach(
    async () => {
      if (!rootPath) return;
      await client.stop();
      edge.dispose();
      managed?.dispose();
      await manager?.deactivate();
      for (const key of ["serverPath", "dotnetPath", "parameterHints", "typeHints"])
        lumine.config.unset(`ide-roslyn.${key}`);
      await lumine.packages.deactivatePackage("ide-roslyn");
      await lumine.packages.deactivatePackage("ide");
      await removeProject(rootPath);
    },
    { timeout: 180000 },
  );
  it(
    "serves compiler diagnostics, every supported language feature and project references",
    { timeout: 180000 },
    async (t) => {
      if (!serverPath || !dotnetPath)
        return t.skip("Roslyn and the .NET SDK are not both available.");
      const fixture = createProject(rootPath);
      await prepareProject(fixture, dotnetPath);
      const { serverInfo } = await client.start();
      assert.equal(serverInfo.name, "CSharpVisualBasicLanguageServerFactory");
      const covered = await exerciseServer(client, fixture);
      assert.ok(covered.length >= 25);
      assert.ok(covered.includes("UTF-16 rename edits"));
      assert.ok(covered.includes("project reference definition"));
    },
  );
  it(
    "downloads the verified official NuGet package and runs its managed DLL",
    {
      timeout: 180000,
      skip:
        !process.env.CI &&
        !process.env.REQUIRE_ROSLYN &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the Roslyn NuGet package.",
    },
    async (t) => {
      if (!serverPath || !dotnetPath)
        return t.skip("Roslyn and the .NET SDK are not both available.");
      const fixture = createProject(rootPath);
      await prepareProject(fixture, dotnetPath);
      await lumine.packages.activatePackage("ide");
      const service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      const ManagedServers = require(
        path.join(lumine.packages.getActivePackage("ide").path, "lib", "managed-servers"),
      );
      const LanguageServerManager = require(
        path.join(lumine.packages.getActivePackage("ide").path, "lib", "language-server-manager"),
      );
      manager = new LanguageServerManager();
      manager.registerAdapter(client.adapter);
      const storagePath = path.join(rootPath, "managed");
      managed = new ManagedServers(manager, { storageRoot: storagePath });
      const server = require("../../lib/server");
      const installed = await server.installServer({
        storagePath,
        version: process.env.ROSLYN_VERSION || "5.13.0-1.26514.10",
        api: managed.apiFor(client.adapter),
      });
      assert.equal(installed.source, "nuget");
      assert.match(installed.checksum, /^sha512:[0-9a-f]{128}$/);
      assert.equal(
        fs.existsSync(
          path.join(
            storagePath,
            "tools",
            "net10.0",
            server.packageFor().target,
            "BuildHost-netcore",
          ),
        ),
        true,
      );
      lumine.config.set("ide-roslyn.serverPath", "");
      const { serverInfo } = await client.start({
        modulePath: path.join(storagePath, installed.module),
        version: installed.version,
      });
      assert.equal(serverInfo.name, "CSharpVisualBasicLanguageServerFactory");
      const covered = await exerciseServer(client, fixture);
      assert.ok(covered.includes("code action edits"));
      assert.ok(service);
      await lumine.packages.deactivatePackage("ide");
    },
  );
});
