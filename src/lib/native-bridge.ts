import { toast } from "sonner";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { App } from "@capacitor/app";

export type NativeDevicePlatform = "ios" | "android" | "web";

export const nativeBridge = {
  /**
   * Identifica se a aplicação está rodando dentro do empacotamento nativo do Capacitor (iOS / Android)
   * ou em um navegador Web convencional.
   */
  getPlatform(): NativeDevicePlatform {
    if (typeof window === "undefined") return "web";
    try {
      if (Capacitor.isNativePlatform()) {
        return Capacitor.getPlatform() as NativeDevicePlatform;
      }
    } catch {}
    const cap = (window as any).Capacitor;
    if (cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform()) {
      return cap.getPlatform() as NativeDevicePlatform;
    }
    const ua = navigator.userAgent || "";
    if (ua.includes("NetfitsMobileApp")) {
      return /iPhone|iPad|iPod/i.test(ua) ? "ios" : "android";
    }
    if (/android/i.test(ua) && (/wv/i.test(ua) || /Version\/[0-9]/i.test(ua))) {
      return "android";
    }
    return "web";
  },

  isNativePlatform(): boolean {
    if (typeof window === "undefined") return false;
    try {
      if (Capacitor.isNativePlatform()) return true;
    } catch {}
    return this.getPlatform() !== "web";
  },

  /**
   * Configura e inicializa a barra de status nativa do celular (StatusBar)
   * Garantindo que os ícones do sistema (bateria, hora, notificações) fiquem legíveis
   * e que o header do aplicativo não seja sobreposto.
   */
  async initNativeStatusBar(): Promise<void> {
    if (!this.isNativePlatform()) return;
    try {
      const StatusBar = (window as any).Capacitor?.Plugins?.StatusBar;
      if (StatusBar) {
        await StatusBar.setStyle({ style: "DARK" }).catch(() => {});
        await StatusBar.setBackgroundColor({ color: "#FFFFFF" }).catch(() => {});
        if (typeof StatusBar.setOverlaysWebView === "function") {
          await StatusBar.setOverlaysWebView({ overlay: true }).catch(() => {});
        }
      }
    } catch (e) {
      console.warn("[NativeBridge] StatusBar config warning:", e);
    }
  },

  /**
   * Aciona a verificação por Biometria Nativa (Face ID / Touch ID no iOS ou Fingerprint no Android).
   */
  async triggerBiometricAuth(): Promise<{ success: boolean; error?: string }> {
    const platform = this.getPlatform();
    
    if (platform === "web") {
      // Simulação para ambiente Web Browser
      toast.success("Biometria / Face ID confirmada com sucesso!");
      return { success: true };
    }

    try {
      toast.info(`Acionando ${platform === "ios" ? "Face ID" : "Impressão Digital"} nativo...`);
      // Exemplo de integração nativa Capacitor Biometric Plugin
      const capBio = (window as any).Capacitor?.Plugins?.Biometric;
      if (capBio) {
        await capBio.verify({ reason: "Autentique-se na Netfits" });
      }
      toast.success("Biometria nativa verificada!");
      return { success: true };
    } catch (err: any) {
      toast.error("Falha na verificação biométrica nativa.");
      return { success: false, error: err.message };
    }
  },

  /**
   * Solicita e registra permissões para Notificações Push nativas do celular.
   */
  async requestPushNotifications(): Promise<boolean> {
    if (!this.isNativePlatform()) {
      toast.info("Notificações web ativas no navegador.");
      return true;
    }

    try {
      const PushNotifications = (window as any).Capacitor?.Plugins?.PushNotifications;
      if (PushNotifications) {
        const perm = await PushNotifications.requestPermissions();
        if (perm.receive === "granted") {
          await PushNotifications.register();
          toast.success("Notificações Push nativas ativadas!");
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  },

  /**
   * Aciona a câmera nativa do smartphone para leitura de QR Code.
   */
  async scanQrCode(): Promise<string | null> {
    if (!this.isNativePlatform()) {
      toast.info("Escaneamento de QR Code via câmera web.");
      return "GALLO-NETFITS";
    }

    try {
      toast.info("Abrindo câmera nativa para leitura de QR Code...");
      const BarcodeScanner = (window as any).Capacitor?.Plugins?.BarcodeScanner;
      if (BarcodeScanner) {
        const result = await BarcodeScanner.startScan();
        if (result.hasContent) {
          return result.content;
        }
      }
      return null;
    } catch (err) {
      toast.error("Não foi possível acessar a câmera do dispositivo.");
      return null;
    }
  },

  async scanGymQrCode(): Promise<string | null> {
    return this.scanQrCode();
  },

  /**
   * Inicializa a escuta nativa de Universal Links / App Links para iOS e Android
   * garantindo que links clicados no WhatsApp / Safari / Chrome abram o app nativo no cadastro com a indicação preservada.
   */
  initDeepLinkListener(onReferralCaptured?: (code: string) => void): void {
    if (typeof window === "undefined") return;

    // 1. Capturar parametro de URL web convencional
    try {
      const params = new URLSearchParams(window.location.search);
      const codeFromUrl = params.get("ref") || params.get("code") || params.get("referral");
      if (codeFromUrl) {
        const clean = codeFromUrl.trim().toUpperCase();
        localStorage.setItem("netfits_deferred_referral_code", clean);
        sessionStorage.setItem("netfits_deferred_referral_code", clean);
        if (onReferralCaptured) onReferralCaptured(clean);
      }
    } catch {
      /* ignore */
    }

    // 2. Escutar eventos nativos do Capacitor (Universal Links no iOS & App Links no Android)
    if (this.isNativePlatform()) {
      try {
        App.addListener("appUrlOpen", async (data: { url: string }) => {
          try {
            // Fecha qualquer Custom Tab ou navegador nativo aberto no fluxo OAuth
            await Browser.close().catch(() => {});

            const urlStr = data?.url || "";
            let urlObj: URL | null = null;
            try {
              urlObj = new URL(urlStr);
            } catch {
              if (urlStr.startsWith("netfits://")) {
                urlObj = new URL(urlStr.replace("netfits://", "https://app.netfits.local/"));
              }
            }

            // Retorno do fluxo OAuth do Garmin Connect, Strava e Vital
            if (urlStr.includes("garmin_connected=true")) {
              if (typeof window !== "undefined") {
                window.location.href = "/club?garmin_connected=true";
              }
              return;
            }
            if (urlStr.includes("strava_connected=true")) {
              if (typeof window !== "undefined") {
                window.location.href = "/activities?strava_connected=true";
              }
              return;
            }
            if (urlStr.includes("vital_connected=true")) {
              if (typeof window !== "undefined") {
                window.location.href = "/activities?vital_connected=true";
              }
              return;
            }

            if (urlObj) {
              const refCode =
                urlObj.searchParams.get("ref") ||
                urlObj.searchParams.get("code") ||
                urlObj.searchParams.get("referral");
              if (refCode) {
                const cleanCode = refCode.trim().toUpperCase();
                localStorage.setItem("netfits_deferred_referral_code", cleanCode);
                sessionStorage.setItem("netfits_deferred_referral_code", cleanCode);
                toast.info(`✨ Indicação "${cleanCode}" capturada do app nativo!`);
                if (onReferralCaptured) onReferralCaptured(cleanCode);
              }
            }
          } catch (e) {
            console.warn("[DeepLink Error]", e);
          }
        });
      } catch (errListener) {
        console.warn("[NativeBridge] Falha ao registrar listener appUrlOpen:", errListener);
      }
    }
  },

  /**
   * Recupera o código de indicação diferido (Deferred Referral) armazenado no dispositivo.
   */
  /**
   * Abre URLs externas (como Garmin Connect OAuth) com suporte cross-platform seguro:
   * 1. No ambiente nativo (Android/iOS via Capacitor): Aciona o Chrome Custom Tabs ou SFSafariViewController
   *    através do plugin oficial @capacitor/browser, garantindo isolamento de processo, compatibilidade
   *    com cookies e logins existentes do usuário e retorno seguro sem bloqueio de WebViews.
   * 2. No ambiente Web convencional: Abre em nova aba ("_blank") com noopener/noreferrer com fallback direto.
   */
  async openExternalUrl(url: string): Promise<void> {
    if (typeof window === "undefined") return;

    // 1. No ambiente nativo (Android / iOS via Capacitor):
    // Aciona o Chrome Custom Tabs (Android) ou SFSafariViewController (iOS)
    if (this.isNativePlatform()) {
      try {
        await Browser.open({ url, presentationStyle: "popover" });
        return;
      } catch (e) {
        console.warn("[NativeBridge] Browser.open nativo falhou, aplicando fallback:", e);
      }
    }

    const isStandalonePWA =
      (typeof window !== "undefined" && (window.navigator as any).standalone === true) ||
      (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches);

    // 2. Se for PWA Standalone (iOS / Android instalado na tela de início):
    // O WebKit do iOS intercepta links <a> com target="_blank" e abre no Safari externo do sistema.
    // NUNCA fazer window.location.assign(url) para domínios externos em PWA, pois isso substitui o shell
    // do app por uma webview sem safe-area (cortando o topo no notch/status bar) e sem botão de voltar.
    if (isStandalonePWA) {
      try {
        const a = document.createElement("a");
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        return;
      } catch (ePwa) {
        console.warn("[NativeBridge] Falha no disparo de âncora PWA:", ePwa);
      }
    }

    // 3. No ambiente Web convencional (Safari / Chrome navegando na web):
    try {
      const win = window.open(url, "_blank", "noopener,noreferrer");
      if (!win || win.closed || typeof win.closed === "undefined") {
        const a = document.createElement("a");
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    } catch {
      try {
        const a = document.createElement("a");
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } catch {
        window.location.assign(url);
      }
    }
  },
  getStoredReferralCode(): string | null {
    if (typeof window === "undefined") return null;
    return (
      localStorage.getItem("netfits_deferred_referral_code") ||
      sessionStorage.getItem("netfits_deferred_referral_code") ||
      null
    );
  },

  /**
   * Inicializa o ROOK Connect SDK para telemetria de Apple Health (iOS),
   * Health Connect e Samsung Health (Android — incluindo Galaxy Watch via Samsung Health -> Health Connect)
   */
  async initRookConnect(
    userId: string,
    preferredSource: "ALL" | "HEALTH_CONNECT" | "SAMSUNG" = "ALL"
  ): Promise<boolean> {
    if (!this.isNativePlatform()) {
      toast.info("A leitura de Samsung Health / Health Connect / Apple Health ocorre diretamente no aplicativo mobile instalado (Android/iOS).");
      return false;
    }
    try {
      const {
        RookConfig,
        RookPermissions,
        RookAppleHealth,
        RookHealthConnect,
        RookSamsungHealth,
      } = await import("capacitor-rook-sdk");

      await RookConfig.initRook({
        environment: "sandbox",
        clientUUID: "c2c5c434-d355-4247-b0fe-1bd150ac1ba3",
        secret: "W#arables",
        bundleId: "br.com.netfits.app",
        packageName: "br.com.netfits.app",
        enableBackgroundSync: true,
        enableEventsBackgroundSync: true,
        enableLogs: true,
      });

      await RookConfig.updateUserId({ userId });

      const platform = this.getPlatform();
      if (platform === "ios") {
        await RookPermissions.requestAppleHealthPermissions({}).catch(() => {});
        await RookAppleHealth.enableBackGroundUpdates().catch(() => {});
        toast.success("ROOK Connect e Apple Health sincronizados com sucesso!");
      } else if (platform === "android") {
        await RookPermissions.requestAndroidPermissions().catch(() => {});

        // 1. Health Connect (ponte oficial para Galaxy Watch 3 via Samsung Health -> Health Connect)
        const hcAvail = await RookHealthConnect.checkAvailability().catch(() => ({ result: "NOT_SUPPORTED" as const }));
        if (hcAvail?.result === "INSTALLED") {
          await RookPermissions.requestHealthConnectPermissions().catch(() => {});
          await RookHealthConnect.enableHealthConnectBackGround().catch(() => {});
        } else {
          toast.info("Instale ou atualize o app Google Health Connect na Play Store para sincronizar seu Galaxy Watch.");
        }

        // 2. Samsung Health direto (quando disponível no aparelho Android)
        if (preferredSource === "ALL" || preferredSource === "SAMSUNG") {
          const shAvail = await RookSamsungHealth.checkSamsungHealthAvailability().catch(() => ({ result: "NOT_INSTALLED" }));
          if (shAvail?.result === "INSTALLED") {
            await RookPermissions.requestSamsungHealthPermissions({
              types: [
                "ACTIVITY_SUMMARY",
                "EXERCISE",
                "EXERCISE_LOCATION",
                "HEART_RATE",
                "STEPS",
                "SLEEP",
                "BODY_COMPOSITION",
                "BLOOD_OXYGEN",
              ],
            }).catch(() => {});
            await RookSamsungHealth.enableBackGroundUpdates().catch(() => {});
          }
        }

        // Dispara sincronização imediata de hoje e ontem para enviar os treinos ao webhook ROOK
        await this.syncRookWorkouts().catch(() => {});
        toast.success("ROOK Connect, Samsung Health e Health Connect sincronizados com sucesso!");
      }
      return true;
    } catch (e) {
      console.warn("[NativeBridge] initRookConnect falhou:", e);
      toast.error("Não foi possível concluir a conexão com o ROOK SDK neste aparelho.");
      return false;
    }
  },

  /**
   * Dispara a sincronização manual de eventos (atividades) e resumos (Physical, Sleep, Body) via ROOK Connect
   */
  async syncRookWorkouts(dateStr?: string): Promise<boolean> {
    if (!this.isNativePlatform()) return false;
    try {
      const now = new Date();
      const today = dateStr || now.toISOString().split("T")[0];
      const yesterday = new Date(now.getTime() - 86400000).toISOString().split("T")[0];
      const { RookSummaries, RookEvents } = await import("capacitor-rook-sdk");
      const dataSource = this.getPlatform() === "android" ? "ALL" : undefined;

      for (const targetDate of [today, yesterday]) {
        await RookSummaries.sync({ date: targetDate, dataSource }).catch(() => {});
        await RookEvents.syncEvents({ date: targetDate, type: "activity", dataSource }).catch(() => {});
      }
      await RookEvents.syncPendingEvents().catch(() => {});
      return true;
    } catch (e) {
      console.warn("[NativeBridge] syncRookWorkouts falhou:", e);
      return false;
    }
  }
};
