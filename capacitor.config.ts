import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "br.com.netfits.app",
  appName: "Netfits",
  webDir: "dist-mobile",
  bundledWebRuntime: false,
  appendUserAgent: "NetfitsMobileApp",
  server: {
    androidScheme: "https",
    iosScheme: "https",
    allowNavigation: [
      "netfits.com.br",
      "*.netfits.com.br",
      "*.mkplace.com.br",
      "*.google-analytics.com",
      "*.googletagmanager.com",
      "*.analytics.google.com"
    ]
  },
  ios: {
    includePlugins: [
      "@aparajita/capacitor-biometric-auth",
      "@capacitor/app",
      "@capacitor/browser",
      "@capacitor/keyboard"
    ]
  },
  plugins: {}
};

export default config;
