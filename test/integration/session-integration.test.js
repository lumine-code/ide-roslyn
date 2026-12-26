const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createProject,
  prepareProject,
  position,
  removeProject,
} = require("../../spec/helpers/project");
const { resolveLiveEnvironment } = require("../../spec/helpers/environment");
const { sameFile } = require("../../spec/helpers/exercise-server");
const until = async (check, label) => {
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error(`${label} timed out`);
};

describe("ide-roslyn real editor integration", () => {
  let serverPath, dotnetPath, rootPath, editor, previousPaths, service, diagnostics, diagnosticEdge;
  before(
    async () => {
      ({ serverPath, dotnetPath } = await resolveLiveEnvironment());
    },
    { timeout: 180000 },
  );

  beforeEach(
    async () => {
      if (!serverPath || !dotnetPath) return;

      previousPaths = lumine.project.getPaths();
      rootPath = fs.mkdtempSync(
        path.join(fs.realpathSync.native(os.tmpdir()), "ide-roslyn-editor-"),
      );
      for (const [key, value] of Object.entries({
        serverPath,
        dotnetPath,
        parameterHints: "enabled",
        typeHints: "enabled",
      }))
        lumine.config.set(`ide-roslyn.${key}`, value);
      for (const name of ["language-csharp", "ide", "ide-roslyn"])
        await lumine.packages.activatePackage(name);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      diagnostics = [];
      diagnosticEdge = service.onDidPublishDiagnostics((event) => diagnostics.push(event));
    },
    { timeout: 180000 },
  );
  afterEach(
    async () => {
      if (!rootPath) return;
      diagnosticEdge?.dispose();
      editor?.destroy();
      for (const name of ["ide-roslyn", "ide", "language-csharp"])
        await lumine.packages.deactivatePackage(name);
      for (const key of [
        "serverPath",
        "dotnetPath",
        "parameterHints",
        "typeHints",
        "features.format",
        "features.hover",
        "features.diagnostics",
      ])
        lumine.config.unset(`ide-roslyn.${key}`);
      lumine.project.setPaths(previousPaths);
      await lumine.fileWatchClient.settlePendingTeardown();
      await removeProject(rootPath);
      editor = null;
    },
    { timeout: 180000 },
  );
  it(
    "routes language features, applies Unicode workspace edits and reattaches after unload",
    { timeout: 180000 },
    async (t) => {
      if (!serverPath || !dotnetPath)
        return t.skip("Roslyn and the .NET SDK are not both available.");
      const fixture = createProject(rootPath);
      await prepareProject(fixture, dotnetPath);
      lumine.project.setPaths([rootPath]);
      editor = await lumine.workspace.open(fixture.filePath);
      editor.setGrammar(lumine.grammars.grammarForScopeName("source.cs"));
      const session = await until(
        async () =>
          (await service.activeSessionsForEditor(editor)).find(
            ({ adapter }) => adapter.id === "ide-roslyn",
          ),
        "Roslyn editor session",
      );
      await until(
        () =>
          diagnostics.some(
            ({ diagnostics: items }) =>
              items.some(({ code }) => code === "CS0103") &&
              items.some(({ code }) => code === "IDE0059"),
          ),
        "compiler and analyzer diagnostics aggregated from independent pull providers",
      );
      const main = lumine.packages.getActivePackage("ide").mainModule;
      const Point = require("lumine").Point;
      const at = (fragment, inside = 0) => {
        const p = position(editor.getText(), fragment, inside);
        return new Point(p.line, p.character);
      };
      const rawHover = await session.request("textDocument/hover", {
        textDocument: { uri: fixture.uri },
        position: position(editor.getText(), "Double(3)", 1),
      });
      assert.ok(JSON.stringify(rawHover).includes("Calculator.Double"));
      if (!session.supports("textDocument/hover", editor))
        throw new Error(
          `C# hover routing suppressed despite static capability ${session.capabilities.hoverProvider}; registrations: ${JSON.stringify([...session.manager.dynamicCapabilities.get(session).values()].filter(({ method }) => method === "textDocument/hover"))}`,
        );
      const suggestions = await main.provideAutocomplete().getSuggestions({
        editor,
        bufferPosition: at("Double(3)", 3),
        prefix: "Dou",
        activatedManually: true,
      });
      assert.equal(
        suggestions.some((item) =>
          (item.displayText || item.text || item.snippet || "").includes("Double"),
        ),
        true,
      );
      assert.ok(
        (
          await main.provideContextHelp().getHelp(editor, at("Double(3)", 1))
        ).contents.value.includes("Calculator.Double"),
      );
      assert.ok(
        (
          await main.provideHoverSignature().getSignature(editor, at("Double(3)", 7))
        ).signatures[0].label.includes("int value"),
      );
      const documentProvider = main.provideDocumentSymbolProvider();
      const source = documentProvider
        .getDocumentSymbolSources(editor)
        .find(({ id }) => id === "ide:ide-roslyn");
      assert.equal(source.state, "ready");
      const symbols = await documentProvider.getDocumentSymbols(editor, { sourceId: source.id });
      assert.equal(
        symbols.some(({ name }) => name.startsWith("Double(")),
        true,
      );
      const projectSymbols = await main
        .provideWorkspaceSymbolProvider()
        .searchWorkspaceSymbols("Double");
      assert.equal(
        projectSymbols.some(({ name }) => name === "Double"),
        true,
      );
      editor.setCursorBufferPosition(at("Triple(3)", 1));
      const definitions = await main.provideDefinitionProvider().getDefinitions(editor);
      assert.equal(
        definitions.some(
          ({ path: target }) => target?.toLowerCase() === fixture.supportPath.toLowerCase(),
        ),
        true,
      );
      editor.setCursorBufferPosition(at("Double(3)", 1));
      const references = await main
        .provideFindReferences()
        .findReferences(editor, at("Double(3)", 1));
      assert.ok(references.references.length >= 2);
      const hints = await main
        .provideInlayHints()
        .inlayHints(editor, [0, editor.getLastBufferRow()]);
      assert.equal(
        hints.some(({ label }) => label.includes("value")),
        true,
      );
      const tokens = await main
        .provideSemanticTokens()
        .semanticTokensInRange(editor, [0, editor.getLastBufferRow()]);
      assert.ok(tokens.length > 0);
      assert.equal(session.supports("textDocument/codeLens", editor), false);
      const intentions = await main
        .provideIntentionsList()
        .getIntentions({ textEditor: editor, bufferPosition: at("missingName()", 1) });
      assert.equal(
        intentions.some(({ title }) => title.includes("Generate method 'missingName'")),
        true,
      );
      assert.equal(
        intentions.some(({ title }) => title.startsWith("Fix All:")),
        false,
      );
      const rename = await main
        .provideRefactor()
        .rename(editor, at("Double(3)", 1), "Twice", { dryRun: true });
      assert.equal(rename.outcome, "edits");
      const renameEdits = [...rename.edits.values()].flat();
      const uri = fixture.uri;
      const applied = await service.applyWorkspaceEdit(
        {
          changes: {
            [uri]: renameEdits.map(({ oldRange, newText }) => ({
              range: {
                start: { line: oldRange[0][0], character: oldRange[0][1] },
                end: { line: oldRange[1][0], character: oldRange[1][1] },
              },
              newText,
            })),
          },
        },
        "Rename C# symbol",
        session,
      );
      assert.equal(applied, true);
      assert.ok(editor.getText().includes('"😀"; var result = Twice(3)'));
      assert.ok(editor.getText().includes("int Twice(int value)"));
      const generated = intentions.find(({ title }) =>
        title.includes("Generate method 'missingName'"),
      );
      // Re-query after the rename: the code action's resolve data belongs to the
      // old document generation and must never be reused after a buffer edit.
      assert.ok(generated);
      const refreshed = await main
        .provideIntentionsList()
        .getIntentions({ textEditor: editor, bufferPosition: at("missingName()", 1) });
      await refreshed
        .find(({ title }) => title.includes("Generate method 'missingName'"))
        .selected();
      assert.ok(editor.getText().includes("void missingName()"));
      assert.ok(editor.getText().includes("😀"));
      await until(() => {
        const items = diagnostics
          .filter(({ session: owner, uri }) => owner === session && sameFile(uri, fixture.filePath))
          .at(-1)?.diagnostics;
        return (
          items &&
          !items.some(({ code }) => code === "CS0103") &&
          items.some(({ code }) => code === "IDE0059")
        );
      }, "compiler diagnostic cleared while unchanged analyzer diagnostics survive");
      const provider = main.provideCodeFormatFile();
      assert.ok((await provider.formatEntireFile(editor)).length > 0);
      for (const [feature, method] of [
        ["autocomplete", "textDocument/completion"],
        ["signature", "textDocument/signatureHelp"],
        ["definition", "textDocument/definition"],
        ["references", "textDocument/references"],
        ["symbols", "textDocument/documentSymbol"],
        ["rename", "textDocument/rename"],
        ["codeActions", "textDocument/codeAction"],
        ["inlayHints", "textDocument/inlayHint"],
        ["semanticTokens", "textDocument/semanticTokens"],
        ["callHierarchy", "textDocument/prepareCallHierarchy"],
        ["typeHierarchy", "textDocument/prepareTypeHierarchy"],
        ["diagnostics", "textDocument/diagnostic"],
      ]) {
        lumine.config.set(`ide-roslyn.features.${feature}`, false);
        assert.equal(await service.activeSessionForFeature(editor, method), null);
        lumine.config.unset(`ide-roslyn.features.${feature}`);
        assert.equal(await service.activeSessionForFeature(editor, method), session);
      }
      lumine.config.set("ide-roslyn.features.format", false);
      assert.equal(await service.activeSessionForFeature(editor, "textDocument/formatting"), null);
      assert.equal(await provider.formatEntireFile(editor), null);
      lumine.config.set("ide-roslyn.features.hover", false);
      assert.equal(await main.provideContextHelp().getHelp(editor, at("Twice(3)", 1)), null);
      lumine.config.set("ide-roslyn.features.hover", true);
      assert.ok(
        (
          await until(async () => {
            const value = await main.provideContextHelp().getHelp(editor, at("Twice(3)", 1));
            return value?.contents.value.includes("Twice") ? value : null;
          }, "hover after feature re-enabling")
        ).contents.value.includes("Twice"),
      );
      await lumine.packages.deactivatePackage("ide-roslyn");
      await until(() => session.state === "stopped", "Roslyn process teardown");
      assert.deepEqual(service.adaptersForEditor(editor), []);
      const previous = lumine.packages.getLoadedPackage("ide-roslyn").mainModule;
      await lumine.packages.unloadPackage("ide-roslyn");
      lumine.packages.loadPackage("ide-roslyn");
      const pkg = await lumine.packages.activatePackage("ide-roslyn");
      assert.notEqual(pkg.mainModule, previous);
      const replacement = await until(
        async () =>
          (await service.activeSessionsForEditor(editor)).find(
            ({ adapter }) => adapter.id === "ide-roslyn",
          ),
        "fresh Roslyn generation",
      );
      assert.notEqual(replacement, session);
      assert.ok(
        (
          await until(async () => {
            const value = await main.provideContextHelp().getHelp(editor, at("Twice(3)", 1));
            return value?.contents.value.includes("Twice") ? value : null;
          }, "hover after package reload")
        ).contents.value.includes("Twice"),
      );
    },
  );
});
