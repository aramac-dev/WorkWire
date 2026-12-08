const { app, protocol } = require("electron");

if (!app.isReady()) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: "app",
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

(async () => {
  await import("./ww-main.mjs");
})().catch((error) => {
  console.error("[WorkWire bootstrap] Failed to start WorkWire.", error);
  process.exit(1);
});
