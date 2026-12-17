<template>
  <q-item
    clickable
    tag="a"
    target="_blank"
    rel="noopener noreferrer"
    :href="safeLink"
  >
    <q-item-section v-if="icon" avatar>
      <q-icon :name="icon" />
    </q-item-section>

    <q-item-section>
      <q-item-label>{{ title }}</q-item-label>
      <q-item-label caption>{{ caption }}</q-item-label>
    </q-item-section>
  </q-item>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import { assertSafeHttpsUrl } from "src/js/url-validation";

export default defineComponent({
  name: "EssentialLink",
  props: {
    title: {
      type: String,
      required: true,
    },

    caption: {
      type: String,
      default: "",
    },

    link: {
      type: String,
      default: "#",
    },

    icon: {
      type: String,
      default: "",
    },
  },
  computed: {
    safeLink(): string {
      const raw = String(this.link || "").trim();
      if (!raw || raw === "#") return "#";
      if (raw.startsWith("/") && !raw.startsWith("//")) return raw;
      try {
        return assertSafeHttpsUrl(raw).toString();
      } catch {
        return "#";
      }
    },
  },
});
</script>
