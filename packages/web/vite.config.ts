import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // "localhost" can resolve to ::1 only, while tauri.conf.json's devUrl waits on 127.0.0.1.
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:3210",
      "/ws": {
        target: "ws://127.0.0.1:3210",
        ws: true,
      },
    },
  },
});
