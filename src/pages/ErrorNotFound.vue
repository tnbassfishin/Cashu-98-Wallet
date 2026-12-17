<template>
  <div
    class="fullscreen bg-dark text-white text-center q-pa-md flex flex-center win98-bsod-page"
  >
    <div class="win98-bsod-inner">
      <div class="win98-bsod-pill" aria-hidden="true">Cashu 98</div>
      <div class="win98-bsod-code" style="font-size: 30vh">
        {{ $t("ErrorNotFound.title") }}
      </div>
      <div class="text-h3 q-pb-lg win98-bsod-text" style="opacity: 0.8">
        {{ $t("ErrorNotFound.text") }}
      </div>
      <p class="win98-bsod-diag" aria-hidden="true">
        A fatal exception 0E has occurred at 0028:C000404F in VXD CASHU98(01).
        The requested wallet route could not be located. Press the button below
        to return safely to your ecash wallet.
      </p>
      <q-btn
        rounded
        size="lg"
        class="q-mt-xl win98-bsod-btn"
        color="white"
        text-color="black"
        unelevated
        to="/"
        :label="$t('ErrorNotFound.actions.home.label')"
      />
    </div>
  </div>
</template>

<script lang="ts">
import { defineComponent } from "vue";

export default defineComponent({
  name: "ErrorNotFound",
});
</script>

<style scoped>
.win98-bsod-pill,
.win98-bsod-diag {
  display: none;
}
</style>
