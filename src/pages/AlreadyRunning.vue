<template>
  <div
    class="fullscreen bg-dark text-white text-center q-pa-md flex flex-center win98-stop-page"
  >
    <div class="win98-stop-dialog">
      <div class="win98-stop-titlebar" aria-hidden="true">
        <span>Cashu 98 — Application Notice</span>
      </div>
      <div class="win98-stop-body">
        <div class="win98-stop-icon" aria-hidden="true">
          <svg
            width="32"
            height="32"
            viewBox="0 0 16 16"
            shape-rendering="crispEdges"
          >
            <rect x="4" y="1" width="8" height="14" fill="#000" />
            <rect x="1" y="4" width="14" height="8" fill="#000" />
            <rect x="2" y="2" width="12" height="12" fill="#000" />
            <rect x="4" y="2" width="8" height="12" fill="#c00000" />
            <rect x="2" y="4" width="12" height="8" fill="#c00000" />
            <rect x="3" y="3" width="10" height="10" fill="#c00000" />
            <path
              d="M5 4h2v2h2V4h2v2H9v2h2v2H9V8H7v2H5V8h2V6H5V4z"
              fill="#ffffff"
            />
          </svg>
        </div>
        <div class="win98-stop-copy">
          <div class="text-h3 win98-stop-title">
            {{ $t("AlreadyRunning.title") }}
          </div>
          <div class="text-h5 q-ma-lg text-grey win98-stop-text">
            {{ $t("AlreadyRunning.text") }}
          </div>
        </div>
      </div>
      <div class="win98-stop-actions">
        <q-btn
          rounded
          class="q-mt-md"
          color="white"
          text-color="black"
          unelevated
          to="/"
          :label="$t('AlreadyRunning.actions.retry.label')"
        />
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import { defineComponent } from "vue";

export default defineComponent({
  name: "AlreadyRunning",
});
</script>

<style scoped>
.win98-stop-titlebar,
.win98-stop-icon {
  display: none;
}
</style>
