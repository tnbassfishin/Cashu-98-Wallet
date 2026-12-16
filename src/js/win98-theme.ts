import { ref } from "vue";

export const WIN98_THEME_NAME = "win98";

function readInitialTheme(): boolean {
  if (typeof document !== "undefined") {
    const attr = document.body?.getAttribute("data-theme");
    if (attr) {
      return attr === WIN98_THEME_NAME;
    }
  }
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem("cashu.theme");
      if (!raw) {
        return true;
      }
      const cleaned = String(raw).replace(/^__q_[a-z]+\|/i, "");
      return cleaned === WIN98_THEME_NAME;
    } catch {
      return true;
    }
  }
  return true;
}

export const isWin98Theme = ref<boolean>(readInitialTheme());

export function syncWin98Theme(themeName: string): void {
  isWin98Theme.value = themeName === WIN98_THEME_NAME;
}
