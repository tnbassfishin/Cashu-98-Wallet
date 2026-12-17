import { defineStore } from "pinia";
import { useSettingsStore } from "./settings";
import { useLocalStorage } from "@vueuse/core";

const SAFE_CURRENCY_CODE_RE = /^[A-Z0-9]{2,10}$/;

export function sanitizeExchangeRates(
  rawRates: unknown
): Record<string, number> {
  if (!rawRates || typeof rawRates !== "object" || Array.isArray(rawRates)) {
    return {};
  }
  const clean: Record<string, number> = Object.create(null);
  for (const [code, rawVal] of Object.entries(rawRates)) {
    if (
      !SAFE_CURRENCY_CODE_RE.test(code) ||
      code === "__proto__" ||
      code === "constructor" ||
      code === "prototype"
    ) {
      continue;
    }
    const num = Number(rawVal);
    if (Number.isFinite(num) && num > 0) {
      clean[code] = num;
    }
  }
  return { ...clean };
}

export const usePriceStore = defineStore("price", {
  state: () => ({
    bitcoinPrice: useLocalStorage("cashu.price.bitcoinPrice", 0 as number),
    bitcoinPriceLastUpdated: useLocalStorage(
      "cashu.price.bitcoinPriceLastUpdated",
      0 as number
    ),
    bitcoinPriceMinRefreshInterval: 60_000,
    bitcoinPrices: useLocalStorage(
      "cashu.price.bitcoinPrices",
      {} as Record<string, number>
    ),
  }),
  actions: {
    fetchBitcoinPrice: async function () {
      const settingsStore = useSettingsStore();
      if (!settingsStore.getBitcoinPrice) {
        this.bitcoinPrice = 0;
        this.bitcoinPriceLastUpdated = 0;
        this.bitcoinPrices = {};
        console.log("Not fetching bitcoin price, disabled in settings");
        return;
      }
      if (
        Date.now() - this.bitcoinPriceLastUpdated <
        this.bitcoinPriceMinRefreshInterval
      ) {
        console.log(
          `Not fetching bitcoin price, last updated ${
            Date.now() - this.bitcoinPriceLastUpdated
          }ms ago: ${this.bitcoinPrice}`
        );
        return;
      }
      try {
        const response = await fetch(
          "https://api.coinbase.com/v2/exchange-rates?currency=BTC",
          {
            headers: { Accept: "application/json" },
            redirect: "error",
          }
        );
        if (!response.ok) {
          throw new Error(`Price API error: ${response.status}`);
        }
        const data = await response.json();
        const sanitizedRates = sanitizeExchangeRates(data?.data?.rates);
        if (Object.keys(sanitizedRates).length === 0) {
          throw new Error("Price API returned no valid exchange rates");
        }
        this.bitcoinPrices = sanitizedRates;
        // Never silently substitute USD when another selected currency is missing
        const selectedCurrency = settingsStore.bitcoinPriceCurrency;
        const selectedRate = sanitizedRates[selectedCurrency];
        this.bitcoinPrice =
          typeof selectedRate === "number" &&
          Number.isFinite(selectedRate) &&
          selectedRate > 0
            ? selectedRate
            : 0;
        this.bitcoinPriceLastUpdated = Date.now();
      } catch (error) {
        console.error("Failed to fetch bitcoin price:", error);
      }
    },
    updateBitcoinPriceForCurrentCurrency: function () {
      const settingsStore = useSettingsStore();
      const selectedRate = Number(
        this.bitcoinPrices[settingsStore.bitcoinPriceCurrency]
      );
      this.bitcoinPrice =
        Number.isFinite(selectedRate) && selectedRate > 0 ? selectedRate : 0;
    },
  },
  getters: {
    currentCurrencyPrice(): number {
      const settingsStore = useSettingsStore();
      const selectedRate = Number(
        this.bitcoinPrices[settingsStore.bitcoinPriceCurrency]
      );
      return Number.isFinite(selectedRate) && selectedRate > 0
        ? selectedRate
        : 0;
    },
  },
});
