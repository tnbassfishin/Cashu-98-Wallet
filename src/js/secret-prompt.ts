import { reactive } from "vue";

export type SecretPromptOptions = {
  title: string;
  message?: string;
  label?: string;
  confirm?: boolean;
  confirmLabel?: string;
  minLength?: number;
};

type SecretPromptState = {
  open: boolean;
  title: string;
  message: string;
  label: string;
  confirm: boolean;
  confirmLabel: string;
  minLength: number;
  resolve: ((value: string | null) => void) | null;
};

export const secretPromptState = reactive<SecretPromptState>({
  open: false,
  title: "",
  message: "",
  label: "Secret",
  confirm: false,
  confirmLabel: "Confirm",
  minLength: 1,
  resolve: null,
});

/**
 * Prompts the user for a sensitive secret (passphrase, nsec, bunker token)
 * using a masked password dialog instead of cleartext window.prompt().
 */
export function promptSecret(
  options: SecretPromptOptions
): Promise<string | null> {
  // Cancel any superseded pending prompt
  if (secretPromptState.resolve) {
    secretPromptState.resolve(null);
    secretPromptState.resolve = null;
  }
  return new Promise<string | null>((resolve) => {
    secretPromptState.title = options.title;
    secretPromptState.message = options.message ?? "";
    secretPromptState.label = options.label ?? "Passphrase";
    secretPromptState.confirm = Boolean(options.confirm);
    secretPromptState.confirmLabel = options.confirmLabel ?? "Confirm";
    secretPromptState.minLength = options.minLength ?? 1;
    secretPromptState.resolve = resolve;
    secretPromptState.open = true;
  });
}

export function finishSecretPrompt(value: string | null): void {
  const resolver = secretPromptState.resolve;
  secretPromptState.open = false;
  secretPromptState.resolve = null;
  if (resolver) {
    resolver(value);
  }
}
