import { defineBoot } from "#q-app";
import { createI18n } from "vue-i18n";
import messages from "src/i18n";

// Get stored locale from localStorage or fallback to browser language or en-US
const storedLocale =
  localStorage.getItem("cashu.language") || navigator.language || "en-US";

export const i18n = createI18n({
  locale: storedLocale,
  fallbackLocale: "en-US",
  globalInjection: true,
  messages,
});

export default defineBoot(async ({ app }) => {
  app.use(i18n);
});
