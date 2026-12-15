import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsconfigPaths from "vite-tsconfig-paths";

/**
 * Renomeia o HTML de entrada `index.mobile.html` para `index.html` dentro de `dist-mobile/`,
 * garantindo que o Capacitor carregue 100% da aplicação localmente no binário iOS/Android
 * sem qualquer carregamento remoto de interface (conformidade estrita Apple Guideline 5.6).
 */
function renameMobileHtmlPlugin(): Plugin {
  return {
    name: "rename-mobile-html",
    enforce: "post",
    generateBundle(_options, bundle) {
      if (bundle["index.mobile.html"]) {
        bundle["index.mobile.html"].fileName = "index.html";
      }
    },
  };
}

export default defineConfig({
  define: {
    "import.meta.env.VITE_MOBILE_BUILD": JSON.stringify("true"),
  },
  plugins: [
    tsconfigPaths(),
    tailwindcss(),
    react(),
    renameMobileHtmlPlugin(),
  ],
  publicDir: "public-mobile",
  build: {
    outDir: "dist-mobile",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(__dirname, "index.mobile.html"),
    },
  },
});
