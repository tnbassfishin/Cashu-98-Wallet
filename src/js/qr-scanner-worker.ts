import {
  prepareZXingModule,
  readBarcodes,
  type ReaderOptions,
} from "zxing-wasm/reader";
const defaults: ReaderOptions = {
  formats: ["QRCode"],
  tryHarder: true,
  tryInvert: true,
  tryRotate: true,
  tryDenoise: false,
  tryDownscale: true,
  maxNumberOfSymbols: 1,
};
let options = { ...defaults };
let configured = false;

type ScannerMessage =
  | {
      type: "configure";
      options: Partial<ReaderOptions> & { wasmUrl?: string };
    }
  | { type: "decode"; imageData: ImageData };

// Match @agicash/qr-scanner's worker protocol and decoder defaults.
self.onmessage = async (event: MessageEvent<ScannerMessage>) => {
  if (event.origin && event.origin !== self.location.origin) {
    return;
  }
  const { data } = event;
  if (data.type === "configure") {
    try {
      const { wasmUrl, ...readerOptions } = data.options;
      if (wasmUrl) {
        let resolvedUrl: URL;
        try {
          resolvedUrl = new URL(wasmUrl, self.location.href);
        } catch {
          throw new Error("Invalid WASM URL");
        }
        if (
          resolvedUrl.origin !== self.location.origin ||
          (resolvedUrl.protocol !== "https:" &&
            resolvedUrl.protocol !== "http:")
        ) {
          throw new Error("Cross-origin WASM URL rejected");
        }
        const safeHref = resolvedUrl.href;
        // Camera workers have a separate ZXing instance from the main thread.
        prepareZXingModule({ overrides: { locateFile: () => safeHref } });
        configured = true;
      }
      options = { ...defaults, ...readerOptions, formats: ["QRCode"] };
    } catch (error) {
      self.postMessage({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } else if (data.type === "decode") {
    try {
      if (!configured)
        throw new Error("Missing local QR decoder configuration");
      const decoded = await readBarcodes(data.imageData, options);
      const results = decoded
        .filter((result) => result.isValid)
        .map((result) => ({
          data: result.text,
          cornerPoints: [
            result.position.topLeft,
            result.position.topRight,
            result.position.bottomRight,
            result.position.bottomLeft,
          ],
        }));
      self.postMessage({ type: "result", results });
    } catch (error) {
      self.postMessage({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
};
self.postMessage({ type: "ready" });
