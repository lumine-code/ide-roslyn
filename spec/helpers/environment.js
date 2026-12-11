const { findOnPath } = require("./server-resolution");
exports.resolveLiveEnvironment = async () => {
  const [serverPath, dotnetPath] = await Promise.all([
    process.env.CSHARP_SERVER_PATH || findOnPath("roslyn-language-server"),
    process.env.CSHARP_DOTNET_PATH || findOnPath("dotnet"),
  ]);
  if (process.env.REQUIRE_ROSLYN && (!serverPath || !dotnetPath))
    throw new Error("CI requires a real Roslyn language server and a .NET 10 SDK.");
  return { serverPath, dotnetPath };
};
