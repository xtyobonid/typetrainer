import { defineConfig } from "vitest/config";
import { backupPlugin } from "./server/backup-plugin";

// A fixed port keeps the browser origin (and therefore the IndexedDB database
// holding all history) identical between `npm run dev` and `npm start`.
const PORT = 5317;

export default defineConfig({
  plugins: [backupPlugin()],
  server: { port: PORT, strictPort: true },
  preview: { port: PORT, strictPort: true },
  test: { environment: "node" },
});
