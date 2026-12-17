<template>
  <q-dialog
    :model-value="state.open"
    persistent
    @hide="onCancel"
  >
    <q-card style="min-width: 320px; max-width: 420px; width: 100%">
      <q-card-section>
        <div class="text-h6">{{ state.title }}</div>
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

        <q-card-actions align="right">
          <q-btn flat label="Cancel" color="grey" @click="onCancel" />
          <q-btn unelevated type="submit" label="Confirm" color="primary" />
        </q-card-actions>
      </q-form>
    </q-card>
  </q-dialog>
</template>

<script lang="ts">
import { defineComponent, ref, watch } from "vue";
import {
  finishSecretPrompt,
  secretPromptState,
} from "src/js/secret-prompt";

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
