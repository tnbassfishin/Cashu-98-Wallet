<template>
  <Win98Shell>
    <q-layout view="lHh Lpr lFf">
      <MainHeader />
      <q-page-container>
        <router-view />
      </q-page-container>
    </q-layout>
  </Win98Shell>
</template>

<script lang="ts">
import { defineComponent } from "vue";
import MainHeader from "components/MainHeader.vue";
import Win98Shell from "components/Win98Shell.vue";

export default defineComponent({
  name: "MainLayout",
  mixins: [windowMixin],
  components: {
    MainHeader,
    Win98Shell,
  },
});
</script>
