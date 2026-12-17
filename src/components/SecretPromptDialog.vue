<template>
  <q-dialog :model-value="state.open" persistent @hide="onCancel">
    <q-card
      class="secret-prompt-card"
      style="min-width: 320px; max-width: 420px; width: 100%"
    >
      <div class="win98-secret-titlebar" aria-hidden="true">
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          shape-rendering="crispEdges"
        >
          <rect x="5" y="2" width="6" height="2" fill="#ffff00" />
          <rect x="4" y="4" width="2" height="3" fill="#ffff00" />
          <rect x="10" y="4" width="2" height="3" fill="#ffff00" />
          <rect x="2" y="7" width="12" height="8" fill="#000000" />
          <rect x="3" y="8" width="10" height="6" fill="#ffff00" />
          <rect x="7" y="10" width="2" height="3" fill="#804000" />
        </svg>
        <span>{{ state.title }}</span>
      </div>
      <q-card-section class="secret-prompt-header">
        <div class="text-h6 secret-prompt-title">{{ state.title }}</div>
        <div v-if="state.message" class="text-caption text-grey-6 q-mt-xs">
          {{ state.message }}
        </div>
      </q-card-section>

      <q-form @submit.prevent="onSubmit">
        <q-card-section class="q-pt-none q-gutter-sm">
          <q-input
            v-model="secretValue"
            :type="showSecret ? 'text' : 'password'"
            outlined
            dense
            autofocus
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            :label="state.label"
            :error="Boolean(errorMessage)"
            :error-message="errorMessage"
          >
            <template v-slot:append>
              <q-icon
                :name="showSecret ? 'visibility_off' : 'visibility'"
                class="cursor-pointer"
                @click="showSecret = !showSecret"
              />
            </template>
          </q-input>

          <q-input
            v-if="state.confirm"
            v-model="confirmValue"
            :type="showSecret ? 'text' : 'password'"
            outlined
            dense
            autocomplete="off"
            autocapitalize="off"
            autocorrect="off"
            spellcheck="false"
            :label="state.confirmLabel"
          />
        </q-card-section>

        <q-card-actions align="right" class="secret-prompt-actions">
          <q-btn flat label="Cancel" color="grey" @click="onCancel" />
          <q-btn unelevated type="submit" label="Confirm" color="primary" />
        </q-card-actions>
      </q-form>
    </q-card>
  </q-dialog>
</template>

<script lang="ts">
import { defineComponent, ref, watch } from "vue";
import { finishSecretPrompt, secretPromptState } from "src/js/secret-prompt";

export default defineComponent({
  name: "SecretPromptDialog",
  setup() {
    const secretValue = ref("");
    const confirmValue = ref("");
    const showSecret = ref(false);
    const errorMessage = ref("");

    const reset = () => {
      secretValue.value = "";
      confirmValue.value = "";
      showSecret.value = false;
      errorMessage.value = "";
    };

    watch(
      () => secretPromptState.open,
      (isOpen) => {
        if (isOpen) {
          reset();
        }
      }
    );

    const onCancel = () => {
      reset();
      finishSecretPrompt(null);
    };

    const onSubmit = () => {
      errorMessage.value = "";
      if (secretValue.value.length < secretPromptState.minLength) {
        errorMessage.value = `Must be at least ${secretPromptState.minLength} characters.`;
        return;
      }
      if (
        secretPromptState.confirm &&
        secretValue.value !== confirmValue.value
      ) {
        errorMessage.value = "Values do not match.";
        return;
      }
      const value = secretValue.value;
      reset();
      finishSecretPrompt(value);
    };

    return {
      state: secretPromptState,
      secretValue,
      confirmValue,
      showSecret,
      errorMessage,
      onCancel,
      onSubmit,
    };
  },
});
</script>

<style scoped>
.win98-secret-titlebar {
  display: none;
}
</style>
