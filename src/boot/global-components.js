import { defineBoot } from "#q-app";

import VueQrcode from "@chenfengyuan/vue-qrcode";

// "async" is optional;
// more info on params: https://v2.quasar.dev/quasar-cli/boot-files
export default defineBoot(async ({ app }) => {
  app.component(VueQrcode.name, VueQrcode);
});
