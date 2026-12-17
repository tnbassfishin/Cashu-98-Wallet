<script lang="ts">
import QrScanner, {
  CameraNotFoundError,
  CameraPermissionError,
  type ScanResult,
} from "@agicash/qr-scanner";
import { URDecoder } from "@gandlaf21/bc-ur";
import workerUrl from "virtual:qr-scanner-worker-url";
import zxingReaderWasmUrl from "zxing-wasm/reader/zxing_reader.wasm?url";
import { useCameraStore } from "src/stores/camera";
import { mapActions, mapState } from "pinia";
import { useUiStore } from "src/stores/ui";

// Keep the worker message cloneable when Vue makes the scanner instance reactive.
const MAX_QR_TEXT_BYTES = 256 * 1024;
const MAX_UR_CBOR_BYTES = 256 * 1024;
const decoderOptions = Object.freeze({
  tryHarder: true,
  wasmUrl: new URL(zxingReaderWasmUrl, document.baseURI).href,
});
QrScanner.setWorkerUrl(workerUrl);
QrScanner.configureWasm({
  locateFile: () => zxingReaderWasmUrl,
});

export default {
  emits: ["decode"],
  data(): {
    qrScanner: QrScanner | null;
    urDecoder: URDecoder | null;
    urDecoderProgress: number;
    cameraErrorKey: string | null;
  } {
    return {
      qrScanner: null,
      urDecoder: null,
      urDecoderProgress: 0,
      cameraErrorKey: null,
    };
  },
  mounted() {
    this.qrScanner = new QrScanner(
      this.$refs.cameraEl as HTMLVideoElement,
      (result: ScanResult) => {
        this.handleResult(result);
      },
      {
        decoderOptions,
        calculateScanRegion: (video) => ({
          x: 0,
          y: 0,
          width: video.videoWidth,
          height: video.videoHeight,
        }),
        highlightCodeOutline: true,
        onDecodeError: () => {},
      }
    );
    this.qrScanner.start().catch((error: unknown) => {
      console.error("Could not start QR scanner:", error);
      if (error instanceof CameraPermissionError) {
        this.cameraErrorKey = "QrcodeReader.errors.camera_permission";
      } else if (error instanceof CameraNotFoundError) {
        this.cameraErrorKey = "QrcodeReader.errors.camera_not_found";
      } else {
        this.cameraErrorKey = "QrcodeReader.errors.camera_unavailable";
      }
    });
    this.urDecoder = new URDecoder();
  },
  computed: {
    ...mapState(useCameraStore, ["camera", "hasCamera"]),
    canPasteFromClipboard: function () {
      return (
        window.isSecureContext &&
        navigator.clipboard &&
        navigator.clipboard.readText
      );
    },
  },
  methods: {
    ...mapActions(useCameraStore, ["closeCamera", "showCamera"]),
    handleResult(result: ScanResult) {
      if (
        typeof result?.data !== "string" ||
        !result.data ||
        result.data.length > MAX_QR_TEXT_BYTES
      ) {
        return;
      }
      // if this is a multipart-qr code, do not yet emit
      if (result.data.toLowerCase().startsWith("ur:")) {
        try {
          if (!this.urDecoder) {
            this.urDecoder = new URDecoder();
          }
          this.urDecoder.receivePart(result.data);
          if (this.urDecoder.isError()) {
            this.urDecoder = new URDecoder();
            this.urDecoderProgress = 0;
            return;
          }
          this.urDecoderProgress =
            this.urDecoder.estimatedPercentComplete() || 0;
          if (this.urDecoder.isComplete() && this.urDecoder.isSuccess()) {
            const ur = this.urDecoder.resultUR();
            if (!ur?.cbor || ur.cbor.length > MAX_UR_CBOR_BYTES) {
              throw new Error("UR CBOR payload exceeds maximum allowed size");
            }
            const decoded = ur.decodeCBOR();
            this.$emit("decode", decoded.toString());
            this.qrScanner?.stop();
            this.urDecoder = new URDecoder();
            this.urDecoderProgress = 0;
          }
        } catch (err) {
          console.warn("Invalid animated UR QR frame; resetting decoder:", err);
          this.urDecoder = new URDecoder();
          this.urDecoderProgress = 0;
        }
      } else {
        this.$emit("decode", result.data);
        this.qrScanner?.stop();
      }
    },
    pasteToParseDialog: async function () {
      try {
        const text = await useUiStore().pasteFromClipboard();
        if (
          typeof text === "string" &&
          text.length > 0 &&
          text.length <= MAX_QR_TEXT_BYTES
        ) {
          this.$emit("decode", text);
        }
      } catch (error) {
        console.error("Failed to paste from clipboard:", error);
      }
    },
  },
  unmounted() {
    this.qrScanner?.destroy();
  },
};
</script>
<template>
  <q-card class="qr-reader-card">
    <div class="win98-qr-titlebar" aria-hidden="true">
      <span>Scan QR Code</span>
    </div>
    <div class="text-center qr-reader-body">
      <!-- v-show, not v-if: the scanner needs the video element on mount -->
      <div v-show="!cameraErrorKey" class="qr-video-frame">
        <video ref="cameraEl" style="width: 100%"></video>
      </div>
      <div v-if="cameraErrorKey" class="q-pa-md text-body2">
        {{ $t(cameraErrorKey) }}
      </div>
      <div>
        <div class="row q-justify-center">
          <q-linear-progress
            rounded
            size="30px"
            v-if="urDecoderProgress > 0"
            :value="urDecoderProgress"
            :indeterminate="urDecoderProgress === 0"
            class="q-mt-none qr-ur-progress"
            color="secondary"
          >
            <div class="absolute-full flex flex-center">
              <q-badge
                color="white"
                text-color="secondary"
                style="font-size: 1rem; padding: 5px"
                class="text-weight-bold qr-ur-badge"
                :label="
                  $t('QrcodeReader.progress.text', {
                    percentage: $t('QrcodeReader.progress.percentage', {
                      percentage: Math.round(urDecoderProgress * 100),
                    }),
                    addon:
                      urDecoderProgress > 0.9
                        ? $t('QrcodeReader.progress.keep_scanning_text')
                        : '',
                  })
                "
              />
            </div>
          </q-linear-progress>
        </div>
      </div>
    </div>
    <div class="row q-my-sm qr-reader-actions">
      <q-btn
        unelevated
        v-if="canPasteFromClipboard"
        @click="pasteToParseDialog"
      >
        <q-icon name="content_paste" class="q-mr-sm" />
        {{ $t("QrcodeReader.actions.paste.label") }}</q-btn
      >
      <q-btn @click="closeCamera" flat color="grey" class="q-ml-auto">{{
        $t("QrcodeReader.actions.close.label")
      }}</q-btn>
    </div>
  </q-card>
</template>

<style scoped>
.win98-qr-titlebar {
  display: none;
}
</style>
