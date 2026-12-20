"use strict";
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
const result = spawnSync("dotnet", ["build", path.join(root, "tools/oma-write-guard/oma-write-guard.csproj"),
  "--configuration", "Release", "--output", path.join(root, "work/build/oma-write-guard"),
  `-p:BaseIntermediateOutputPath=${path.join(root, "work/build/oma-write-guard-obj")}${path.sep}`], {
  cwd: root, stdio: "inherit", windowsHide: true, env: { ...process.env,
    DOTNET_CLI_HOME: path.join(root, "work/dotnet-home"), DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_GENERATE_ASPNET_CERTIFICATE: "false" }
});
process.exitCode = result.status ?? 1;
