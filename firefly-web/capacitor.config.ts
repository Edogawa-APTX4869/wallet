import type { CapacitorConfig } from "@capacitor/cli";

const serverUrl = process.env.CAPACITOR_SERVER_URL?.trim();

const config: CapacitorConfig = {
  appId: "com.alqubaiti.wallet",
  appName: "Wallet",
  webDir: "out",
  server: {
    ...(serverUrl ? { url: serverUrl } : {}),
    cleartext: true,
    allowNavigation: ["*"],
    androidScheme: "https",
  },
  android: {
    allowMixedContent: true,
    // Keep false so WebView delegates to Chromium's real InputConnection —
    // captureInput:true returns a bare BaseInputConnection(false) that breaks
    // Gboard/Samsung glide typing, predictions, and HTML inputMode keypads.
    captureInput: false,
    webContentsDebuggingEnabled: false,
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 500,
      launchAutoHide: true,
      backgroundColor: "#161821",
      showSpinner: false,
    },
    StatusBar: {
      overlaysWebView: false,
    },
  },
};

export default config;
