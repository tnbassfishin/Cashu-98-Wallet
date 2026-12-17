<template>
  <template v-if="isWin98">
    <div class="win98-desktop" @click="closeMenus">
      <div ref="stageRef" class="win98-desktop-stage">
        <!-- Desktop Shortcut Icons (Desktop viewports) -->
        <div class="win98-desktop-icons" aria-label="Desktop Shortcuts">
          <button
            v-for="icon in desktopIcons"
            :key="icon.id"
            type="button"
            class="win98-desktop-icon"
            :class="{
              'win98-desktop-icon--selected': selectedIcon === icon.id,
            }"
            @click.stop="handleDesktopIcon(icon)"
          >
            <span class="win98-desktop-icon-art" v-html="icon.svg"></span>
            <span class="win98-desktop-icon-label">{{ icon.label }}</span>
          </button>
        </div>

        <!-- Main Application Window -->
        <div
          v-show="!isMinimized"
          ref="windowRef"
          class="win98-window"
          :class="{
            'win98-window--maximized': isMaximized,
            'win98-window--subpage': isSubpage,
            'win98-window--dragging': isDragging,
          }"
          :style="windowDragStyle"
          @click.stop="closeMenus"
        >
          <!-- Title Bar -->
          <div
            class="win98-titlebar"
            @dblclick="toggleMaximize"
            @pointerdown="startWindowDrag"
          >
            <div class="win98-titlebar-left">
              <span class="win98-titlebar-icon" aria-hidden="true">
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  shape-rendering="crispEdges"
                >
                  <rect x="2" y="2" width="12" height="12" fill="#000000" />
                  <rect x="3" y="3" width="10" height="10" fill="#ffff00" />
                  <rect x="4" y="4" width="8" height="8" fill="#c0a000" />
                  <rect x="5" y="5" width="6" height="6" fill="#ffff00" />
                  <rect x="7" y="4" width="2" height="8" fill="#804000" />
                  <rect x="6" y="5" width="4" height="1" fill="#804000" />
                  <rect x="6" y="7" width="4" height="2" fill="#804000" />
                  <rect x="6" y="10" width="4" height="1" fill="#804000" />
                </svg>
              </span>
              <span class="win98-titlebar-text">{{ windowTitle }}</span>
            </div>
            <div class="win98-titlebar-controls">
              <button
                v-if="isSubpage"
                type="button"
                class="win98-winbtn win98-winbtn--mobile-back"
                aria-label="Back"
                title="Back"
                @click.stop="goBack"
              >
                <svg
                  width="9"
                  height="9"
                  viewBox="0 0 9 9"
                  shape-rendering="crispEdges"
                  aria-hidden="true"
                >
                  <path d="M6 1H5v1H4v1H3v1H2v1h1v1h1v1h1v1h1V1z" fill="#000" />
                </svg>
              </button>
              <button
                v-else
                type="button"
                class="win98-winbtn win98-winbtn--mobile-refresh"
                aria-label="Refresh Wallet"
                title="Refresh Wallet"
                :disabled="uiStore.globalMutexLock"
                @click.stop="refreshWallet"
              >
                <svg
                  width="11"
                  height="11"
                  viewBox="0 0 11 11"
                  shape-rendering="crispEdges"
                  aria-hidden="true"
                >
                  <rect x="3" y="1" width="5" height="1" fill="#000" />
                  <rect x="2" y="2" width="1" height="2" fill="#000" />
                  <rect x="8" y="2" width="1" height="2" fill="#000" />
                  <rect x="7" y="4" width="3" height="1" fill="#000" />
                  <rect x="8" y="5" width="1" height="1" fill="#000" />
                  <rect x="3" y="9" width="5" height="1" fill="#000" />
                  <rect x="2" y="7" width="1" height="2" fill="#000" />
                  <rect x="8" y="7" width="1" height="2" fill="#000" />
                  <rect x="1" y="6" width="3" height="1" fill="#000" />
                  <rect x="2" y="5" width="1" height="1" fill="#000" />
                </svg>
              </button>
              <button
                type="button"
                class="win98-winbtn win98-winbtn--desktop-only"
                aria-label="Minimize"
                title="Minimize"
                @click.stop="isMinimized = true"
              >
                <svg
                  width="9"
                  height="9"
                  viewBox="0 0 9 9"
                  shape-rendering="crispEdges"
                  aria-hidden="true"
                >
                  <rect x="1" y="7" width="6" height="2" fill="#000000" />
                </svg>
              </button>
              <button
                type="button"
                class="win98-winbtn win98-winbtn--desktop-only"
                :aria-label="isMaximized ? 'Restore' : 'Maximize'"
                :title="isMaximized ? 'Restore' : 'Maximize'"
                @click.stop="toggleMaximize"
              >
                <svg
                  v-if="!isMaximized"
                  width="9"
                  height="9"
                  viewBox="0 0 9 9"
                  shape-rendering="crispEdges"
                  aria-hidden="true"
                >
                  <rect x="0" y="0" width="9" height="2" fill="#000000" />
                  <rect x="0" y="0" width="1" height="9" fill="#000000" />
                  <rect x="8" y="0" width="1" height="9" fill="#000000" />
                  <rect x="0" y="8" width="9" height="1" fill="#000000" />
                </svg>
                <svg
                  v-else
                  width="9"
                  height="9"
                  viewBox="0 0 9 9"
                  shape-rendering="crispEdges"
                  aria-hidden="true"
                >
                  <rect x="2" y="0" width="7" height="2" fill="#000000" />
                  <rect x="8" y="0" width="1" height="6" fill="#000000" />
                  <rect x="2" y="0" width="1" height="2" fill="#000000" />
                  <rect x="0" y="3" width="7" height="2" fill="#000000" />
                  <rect x="0" y="3" width="1" height="6" fill="#000000" />
                  <rect x="6" y="3" width="1" height="6" fill="#000000" />
                  <rect x="0" y="8" width="7" height="1" fill="#000000" />
                </svg>
              </button>
              <button
                type="button"
                class="win98-winbtn win98-winbtn--close"
                :class="{ 'win98-winbtn--desktop-only': !isSubpage }"
                :aria-label="isSubpage ? 'Back to Wallet' : 'Minimize Window'"
                :title="isSubpage ? 'Close Window' : 'Minimize'"
                @click.stop="handleCloseButton"
              >
                <svg
                  width="9"
                  height="9"
                  viewBox="0 0 9 9"
                  shape-rendering="crispEdges"
                  aria-hidden="true"
                >
                  <path
                    d="M1 1h2v1h1v1h1V2h1V1h2v1H7v1H6v1H5v1h1v1h1v1h1v1H6V7H5V6H4v1H3v1H1V7h1V6h1V5h1V4H3V3H2V2H1V1z"
                    fill="#000000"
                  />
                </svg>
              </button>
            </div>
          </div>

          <!-- Classic Windows 98 Menu Bar -->
          <div class="win98-menubar" role="menubar" aria-label="Wallet Menu">
            <div v-for="menu in menus" :key="menu.id" class="win98-menu-wrap">
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                :aria-expanded="openMenu === menu.id"
                class="win98-menu-trigger"
                :class="{ 'win98-menu-trigger--open': openMenu === menu.id }"
                @click.stop="toggleMenu(menu.id)"
                @mouseenter="openMenu && (openMenu = menu.id)"
              >
                <span class="win98-accel">{{ menu.label.charAt(0) }}</span
                >{{ menu.label.slice(1) }}
              </button>
              <div
                v-if="openMenu === menu.id"
                class="win98-dropdown"
                role="menu"
                :aria-label="menu.label"
                @click.stop
              >
                <template v-for="(item, idx) in menu.items" :key="idx">
                  <div
                    v-if="item.separator"
                    class="win98-dropdown-sep"
                    role="separator"
                  ></div>
                  <button
                    v-else
                    type="button"
                    class="win98-dropdown-item"
                    role="menuitem"
                    @click="runMenuItem(item)"
                  >
                    <span class="win98-dropdown-check" aria-hidden="true">{{
                      item.checked ? "✓" : ""
                    }}</span>
                    <span class="win98-dropdown-label">{{ item.label }}</span>
                    <span
                      v-if="item.shortcut"
                      class="win98-dropdown-shortcut"
                      >{{ item.shortcut }}</span
                    >
                  </button>
                </template>
              </div>
            </div>

            <div class="win98-menubar-spacer"></div>

            <!-- Quick Win98 Toolbar Actions -->
            <button
              v-if="isSubpage"
              type="button"
              class="win98-menubar-back"
              @click.stop="goBack"
            >
              ◀ Back
            </button>
            <button
              v-else
              type="button"
              class="win98-menubar-back"
              title="Refresh Wallet (F5)"
              aria-label="Refresh Wallet"
              :disabled="uiStore.globalMutexLock"
              @click.stop="refreshWallet"
            >
              Refresh
            </button>
          </div>

          <!-- Window Body (Actual Cashu.me Layout Slot) -->
          <div class="win98-window-body">
            <slot />
          </div>

          <!-- Classic Windows 98 Status Bar -->
          <div class="win98-statusbar">
            <button
              type="button"
              class="win98-status-pane win98-status-pane--grow"
              title="Active Mint — Click to manage mints"
              @click="openMintsTab"
            >
              <span class="win98-status-dot" :class="mintDotClass"></span>
              <span class="win98-status-text">
                {{ activeMintDisplay }}
              </span>
            </button>
            <div
              v-if="isStaging"
              class="win98-status-pane win98-status-pane--warn"
            >
              STAGING
            </div>
            <div class="win98-status-pane win98-status-pane--unit">
              {{ (activeUnit || "sat").toUpperCase() }}
            </div>
            <div class="win98-status-pane win98-status-pane--net">
              <span
                class="win98-status-dot"
                :class="
                  isOffline
                    ? 'win98-status-dot--red'
                    : 'win98-status-dot--green'
                "
              ></span>
              <span>{{ isOffline ? "Offline" : "Online" }}</span>
            </div>
            <div class="win98-status-grip" aria-hidden="true"></div>
          </div>
        </div>

        <!-- Minimized Desktop Hint -->
        <div
          v-if="isMinimized"
          class="win98-minimized-hint"
          @click.stop="isMinimized = false"
        >
          <div class="win98-dialog-mini">
            <div class="win98-titlebar">
              <div class="win98-titlebar-left">
                <span class="win98-titlebar-text">Cashu 98</span>
              </div>
            </div>
            <div class="win98-dialog-mini-body">
              <p>Cashu 98 Wallet is minimized to the taskbar.</p>
              <button
                type="button"
                class="win98-push-btn"
                @click.stop="isMinimized = false"
              >
                Restore Wallet
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Classic Windows 98 Start Menu -->
      <div
        v-if="startMenuOpen"
        class="win98-start-menu"
        role="menu"
        @click.stop
      >
        <div class="win98-start-banner" aria-hidden="true">
          <span class="win98-start-banner-bold">Cashu</span
          ><span class="win98-start-banner-light">98</span>
        </div>
        <div class="win98-start-items">
          <template v-for="(item, idx) in startMenuItems" :key="idx">
            <div
              v-if="item.separator"
              class="win98-dropdown-sep"
              role="separator"
            ></div>
            <button
              v-else
              type="button"
              role="menuitem"
              class="win98-start-item"
              @click="startAction(item.action!)"
            >
              <span
                class="win98-start-item-icon"
                aria-hidden="true"
                v-html="item.svg"
              ></span>
              <span>{{ item.label }}</span>
            </button>
          </template>
        </div>
      </div>

      <!-- Classic Windows 98 Taskbar -->
      <div class="win98-taskbar" @click.stop>
        <button
          type="button"
          class="win98-start-btn"
          :class="{ 'win98-start-btn--pressed': startMenuOpen }"
          aria-haspopup="menu"
          :aria-expanded="startMenuOpen"
          data-testid="win98-start-button"
          @click="toggleStartMenu"
        >
          <svg
            width="16"
            height="14"
            viewBox="0 0 16 14"
            shape-rendering="crispEdges"
            aria-hidden="true"
          >
            <rect x="1" y="1" width="6" height="5" fill="#ff0000" />
            <rect x="8" y="1" width="6" height="5" fill="#008000" />
            <rect x="1" y="7" width="6" height="5" fill="#0000ff" />
            <rect x="8" y="7" width="6" height="5" fill="#ffcc00" />
            <rect x="1" y="1" width="6" height="1" fill="#ff8080" />
            <rect x="8" y="1" width="6" height="1" fill="#80ff80" />
          </svg>
          <span>Start</span>
        </button>

        <div class="win98-taskbar-divider"></div>

        <!-- Active Window Button -->
        <button
          type="button"
          class="win98-task-item"
          :class="{ 'win98-task-item--active': !isMinimized }"
          @click="handleTaskItemClick"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            shape-rendering="crispEdges"
            aria-hidden="true"
          >
            <rect x="2" y="2" width="12" height="12" fill="#000000" />
            <rect x="3" y="3" width="10" height="10" fill="#ffff00" />
            <rect x="5" y="5" width="6" height="6" fill="#c0a000" />
            <rect x="7" y="4" width="2" height="8" fill="#804000" />
          </svg>
          <span class="win98-task-item-label">{{ windowTitle }}</span>
        </button>

        <div class="win98-taskbar-spacer"></div>

        <!-- System Tray -->
        <div class="win98-tray">
          <span
            class="win98-tray-net"
            :title="isOffline ? 'Disconnected' : 'Connected to Cashu network'"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 14 14"
              shape-rendering="crispEdges"
              aria-hidden="true"
            >
              <rect x="1" y="2" width="7" height="6" fill="#000000" />
              <rect
                x="2"
                y="3"
                width="5"
                height="4"
                :fill="isOffline ? '#800000' : '#00ff00'"
              />
              <rect x="6" y="6" width="7" height="6" fill="#000000" />
              <rect
                x="7"
                y="7"
                width="5"
                height="4"
                :fill="isOffline ? '#800000' : '#00ffff'"
              />
            </svg>
          </span>
          <span class="win98-tray-clock">{{ clockText }}</span>
        </div>
      </div>
    </div>
  </template>
  <template v-else>
    <slot />
  </template>
</template>

<script lang="ts">
import { defineComponent, ref, computed, onMounted, onUnmounted } from "vue";
import { useRoute, useRouter } from "vue-router";
import { isWin98Theme } from "src/js/win98-theme";
import { useMintsStore } from "src/stores/mints";
import { useUiStore } from "src/stores/ui";
import { useCameraStore } from "src/stores/camera";
import { useSettingsStore } from "src/stores/settings";
import { getShortUrl } from "src/js/wallet-helpers";

interface DesktopIconDef {
  id: string;
  label: string;
  action: string;
  svg: string;
}

interface MenuItemDef {
  label?: string;
  shortcut?: string;
  checked?: boolean;
  separator?: boolean;
  action?: () => void;
}

interface StartMenuItemDef {
  label?: string;
  action?: string;
  svg?: string;
  separator?: boolean;
}

export default defineComponent({
  name: "Win98Shell",
  props: {
    isSubpage: {
      type: Boolean,
      default: false,
    },
  },
  setup(props) {
    const router = useRouter();
    const route = useRoute();
    const mintsStore = useMintsStore();
    const uiStore = useUiStore();
    const cameraStore = useCameraStore();
    const settingsStore = useSettingsStore();

    const isMinimized = ref(false);
    const isMaximized = ref(false);
    const isDragging = ref(false);
    const stageRef = ref<HTMLElement | null>(null);
    const windowRef = ref<HTMLElement | null>(null);
    const dragOffset = ref({ x: 0, y: 0 });
    const startMenuOpen = ref(false);
    const openMenu = ref<string | null>(null);
    const selectedIcon = ref<string>("wallet");
    const isOffline = ref(
      typeof navigator !== "undefined" ? !navigator.onLine : false
    );
    const clockText = ref("");

    const updateClock = () => {
      const now = new Date();
      clockText.value = now.toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      });
    };

    let clockTimer: number | null = null;
    const onOnline = () => {
      isOffline.value = false;
    };
    const onOffline = () => {
      isOffline.value = true;
    };
    const isStaging = computed(
      () =>
        typeof location !== "undefined" && location.host.includes("staging")
    );

    const refreshWallet = () => {
      if (uiStore.globalMutexLock) return;
      window.location.reload();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable);

      if (e.key === "Escape") {
        startMenuOpen.value = false;
        openMenu.value = null;
        return;
      }

      if (openMenu.value && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
        e.preventDefault();
        const ids = menus.value.map((m) => m.id);
        const idx = ids.indexOf(openMenu.value);
        const nextIdx =
          e.key === "ArrowRight"
            ? (idx + 1) % ids.length
            : (idx - 1 + ids.length) % ids.length;
        openMenu.value = ids[nextIdx];
        return;
      }

      if (
        (openMenu.value || startMenuOpen.value) &&
        (e.key === "ArrowDown" || e.key === "ArrowUp")
      ) {
        const container = openMenu.value
          ? document.querySelector(".win98-dropdown")
          : document.querySelector(".win98-start-menu");
        if (!container) return;
        const items = Array.from(
          container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
        );
        if (!items.length) return;
        e.preventDefault();
        const current = items.indexOf(
          document.activeElement as HTMLButtonElement
        );
        const next =
          e.key === "ArrowDown"
            ? current < 0
              ? 0
              : (current + 1) % items.length
            : current <= 0
              ? items.length - 1
              : current - 1;
        items[next]?.focus();
        return;
      }

      if (e.altKey && !e.ctrlKey && !e.metaKey && !isEditable) {
        const key = e.key.toLowerCase();
        if (key === "r") {
          e.preventDefault();
          startAction("receive");
        } else if (key === "s") {
          e.preventDefault();
          startAction("send");
        } else if (key === "m") {
          e.preventDefault();
          startAction("mints");
        }
      }
    };

    let dragStartPointer = { x: 0, y: 0 };
    let dragStartOffset = { x: 0, y: 0 };

    const windowDragStyle = computed(() => {
      if (
        isMaximized.value ||
        (dragOffset.value.x === 0 && dragOffset.value.y === 0)
      ) {
        return {};
      }
      return {
        transform: `translate(${dragOffset.value.x}px, ${dragOffset.value.y}px)`,
      };
    });

    const onWindowPointerMove = (e: PointerEvent) => {
      if (!isDragging.value) return;
      const stage = stageRef.value;
      const winEl = windowRef.value;
      let nextX = dragStartOffset.x + (e.clientX - dragStartPointer.x);
      let nextY = dragStartOffset.y + (e.clientY - dragStartPointer.y);
      if (stage && winEl) {
        const maxX = Math.max(
          0,
          Math.floor((stage.clientWidth - winEl.offsetWidth) / 2)
        );
        const maxY = Math.max(
          0,
          Math.floor((stage.clientHeight - winEl.offsetHeight) / 2)
        );
        nextX = Math.max(-maxX, Math.min(maxX, nextX));
        nextY = Math.max(-maxY, Math.min(maxY, nextY));
      }
      dragOffset.value = { x: Math.round(nextX), y: Math.round(nextY) };
    };

    const stopWindowDrag = () => {
      if (!isDragging.value) return;
      isDragging.value = false;
      window.removeEventListener("pointermove", onWindowPointerMove);
      window.removeEventListener("pointerup", stopWindowDrag);
      window.removeEventListener("pointercancel", stopWindowDrag);
    };

    const startWindowDrag = (e: PointerEvent) => {
      if (e.button !== 0) return;
      if (typeof window === "undefined" || window.innerWidth < 960) return;
      if (isMaximized.value) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button")) return;
      isDragging.value = true;
      dragStartPointer = { x: e.clientX, y: e.clientY };
      dragStartOffset = { ...dragOffset.value };
      window.addEventListener("pointermove", onWindowPointerMove);
      window.addEventListener("pointerup", stopWindowDrag);
      window.addEventListener("pointercancel", stopWindowDrag);
    };

    const onWindowResize = () => {
      if (typeof window !== "undefined" && window.innerWidth < 960) {
        dragOffset.value = { x: 0, y: 0 };
      }
    };

    onMounted(() => {
      updateClock();
      clockTimer = window.setInterval(updateClock, 15000);
      window.addEventListener("online", onOnline);
      window.addEventListener("offline", onOffline);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("resize", onWindowResize);
    });

    onUnmounted(() => {
      if (clockTimer !== null) {
        clearInterval(clockTimer);
      }
      stopWindowDrag();
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onWindowResize);
    });

    const isWin98 = computed(() => isWin98Theme.value);

    const activeUnit = computed(() => mintsStore.activeUnit || "sat");

    const activeMintObj = computed(() => {
      const url = mintsStore.activeMintUrl;
      if (!url) return null;
      return mintsStore.mints.find((m: any) => m.url === url) || null;
    });

    const activeMintDisplay = computed(() => {
      if (!mintsStore.activeMintUrl) {
        return "No mint connected";
      }
      const mint = activeMintObj.value as any;
      return (
        mint?.nickname ||
        mint?.info?.name ||
        getShortUrl(mintsStore.activeMintUrl)
      );
    });

    const mintDotClass = computed(() => {
      if (!mintsStore.activeMintUrl) return "win98-status-dot--grey";
      const mint = activeMintObj.value as any;
      if (mint?.errored) return "win98-status-dot--red";
      return "win98-status-dot--green";
    });

    const windowTitle = computed(() => {
      const p = route.path;
      if (p === "/" || p === "") return "Cashu 98 — Ecash Wallet";
      if (p === "/settings") return "Control Panel — Cashu 98";
      if (p === "/settings/backup") return "Backup & Restore — Cashu 98";
      if (p === "/settings/appearance") return "Display Properties — Cashu 98";
      if (p === "/settings/nostr") return "Nostr Properties — Cashu 98";
      if (p === "/settings/nwc") return "Nostr Wallet Connect — Cashu 98";
      if (p === "/settings/p2pk") return "P2PK Keys — Cashu 98";
      if (p === "/settings/lightning-address")
        return "Lightning Address — Cashu 98";
      if (p === "/settings/payment-requests")
        return "Payment Requests — Cashu 98";
      if (p === "/settings/language") return "Regional Settings — Cashu 98";
      if (p === "/settings/privacy") return "Privacy Settings — Cashu 98";
      if (p === "/settings/experimental") return "Experimental — Cashu 98";
      if (p === "/settings/advanced") return "System Properties — Cashu 98";
      if (p === "/settings/about") return "About Cashu 98";
      if (p.startsWith("/discoverMints")) return "Mint Explorer — Cashu 98";
      if (p.startsWith("/mintdetails")) return "Mint Properties — Cashu 98";
      if (p.startsWith("/mintratings")) return "Mint Reviews — Cashu 98";
      if (p.startsWith("/restore")) return "Restore Wizard — Cashu 98";
      if (p.startsWith("/terms")) return "Terms of Service — Cashu 98";
      return "Cashu 98 — Ecash Wallet";
    });

    const closeMenus = () => {
      startMenuOpen.value = false;
      openMenu.value = null;
    };

    const toggleStartMenu = () => {
      openMenu.value = null;
      startMenuOpen.value = !startMenuOpen.value;
    };

    const toggleMenu = (id: string) => {
      startMenuOpen.value = false;
      openMenu.value = openMenu.value === id ? null : id;
    };

    const toggleMaximize = () => {
      isMaximized.value = !isMaximized.value;
      if (isMaximized.value) {
        dragOffset.value = { x: 0, y: 0 };
      }
    };

    const goBack = () => {
      if (window.history.state && window.history.state.back) {
        router.back();
        return;
      }
      const parentPath = route.path.replace(/\/[^/]+\/?$/, "");
      router.push(parentPath.length > 0 ? parentPath : "/");
    };

    const handleCloseButton = () => {
      if (props.isSubpage) {
        router.push("/");
      } else {
        isMinimized.value = true;
      }
    };

    const handleTaskItemClick = () => {
      const isCompact =
        typeof window !== "undefined" && window.innerWidth < 640;
      if (isCompact) {
        isMinimized.value = false;
        if (props.isSubpage) {
          router.push("/");
        }
        return;
      }
      isMinimized.value = !isMinimized.value;
    };

    const ensureOnWalletThen = async (fn: () => void) => {
      isMinimized.value = false;
      if (route.path !== "/") {
        await router.push("/");
      }
      fn();
    };

    const openMintsTab = () => {
      ensureOnWalletThen(() => {
        uiStore.expandHistory = true;
        uiStore.tab = "mints";
      });
    };

    const startAction = (action: string) => {
      closeMenus();
      isMinimized.value = false;
      switch (action) {
        case "wallet":
          router.push("/");
          break;
        case "receive":
          ensureOnWalletThen(() => {
            uiStore.showReceiveDialog = true;
          });
          break;
        case "send":
          ensureOnWalletThen(() => {
            uiStore.showSendDialog = true;
          });
          break;
        case "scan":
          ensureOnWalletThen(() => {
            cameraStore.showCamera();
          });
          break;
        case "mints":
          openMintsTab();
          break;
        case "discover":
          router.push("/discoverMints");
          break;
        case "backup":
          router.push("/settings/backup");
          break;
        case "nwc":
          router.push("/settings/nwc");
          break;
        case "settings":
          router.push("/settings");
          break;
        case "appearance":
          router.push("/settings/appearance");
          break;
        case "about":
          router.push("/settings/about");
          break;
        case "reload":
          window.location.reload();
          break;
      }
    };

    const desktopIcons: DesktopIconDef[] = [
      {
        id: "wallet",
        label: "Cashu 98",
        action: "wallet",
        svg: `<svg width="32" height="32" viewBox="0 0 32 32" shape-rendering="crispEdges">
          <rect x="4" y="6" width="24" height="20" fill="#000000"/>
          <rect x="5" y="7" width="22" height="18" fill="#c0c0c0"/>
          <rect x="6" y="8" width="20" height="4" fill="#000080"/>
          <rect x="7" y="13" width="18" height="11" fill="#ffffff"/>
          <rect x="11" y="14" width="10" height="9" fill="#ffff00"/>
          <rect x="12" y="15" width="8" height="7" fill="#c0a000"/>
          <rect x="15" y="14" width="2" height="9" fill="#804000"/>
          <rect x="13" y="16" width="6" height="1" fill="#804000"/>
          <rect x="13" y="18" width="6" height="1" fill="#804000"/>
          <rect x="13" y="20" width="6" height="1" fill="#804000"/>
        </svg>`,
      },
      {
        id: "receive",
        label: "Receive",
        action: "receive",
        svg: `<svg width="32" height="32" viewBox="0 0 32 32" shape-rendering="crispEdges">
          <rect x="5" y="16" width="22" height="11" fill="#000000"/>
          <rect x="6" y="17" width="20" height="9" fill="#c0c0c0"/>
          <rect x="7" y="18" width="18" height="7" fill="#ffffff"/>
          <rect x="13" y="4" width="6" height="10" fill="#008000"/>
          <rect x="9" y="12" width="14" height="2" fill="#008000"/>
          <rect x="11" y="14" width="10" height="2" fill="#008000"/>
          <rect x="13" y="16" width="6" height="2" fill="#008000"/>
          <rect x="15" y="18" width="2" height="2" fill="#008000"/>
        </svg>`,
      },
      {
        id: "send",
        label: "Send",
        action: "send",
        svg: `<svg width="32" height="32" viewBox="0 0 32 32" shape-rendering="crispEdges">
          <rect x="4" y="10" width="24" height="16" fill="#000000"/>
          <rect x="5" y="11" width="22" height="14" fill="#ffffc0"/>
          <rect x="6" y="12" width="20" height="12" fill="#ffffff"/>
          <rect x="6" y="12" width="4" height="2" fill="#000080"/>
          <rect x="10" y="14" width="4" height="2" fill="#000080"/>
          <rect x="14" y="16" width="4" height="2" fill="#000080"/>
          <rect x="18" y="14" width="4" height="2" fill="#000080"/>
          <rect x="22" y="12" width="4" height="2" fill="#000080"/>
          <rect x="14" y="4" width="4" height="6" fill="#ff8000"/>
          <rect x="12" y="6" width="8" height="2" fill="#ff8000"/>
        </svg>`,
      },
      {
        id: "mints",
        label: "Mints",
        action: "mints",
        svg: `<svg width="32" height="32" viewBox="0 0 32 32" shape-rendering="crispEdges">
          <rect x="4" y="11" width="24" height="3" fill="#000000"/>
          <rect x="6" y="8" width="20" height="3" fill="#808080"/>
          <rect x="10" y="5" width="12" height="3" fill="#c0c0c0"/>
          <rect x="6" y="14" width="4" height="10" fill="#c0c0c0"/>
          <rect x="14" y="14" width="4" height="10" fill="#c0c0c0"/>
          <rect x="22" y="14" width="4" height="10" fill="#c0c0c0"/>
          <rect x="7" y="14" width="2" height="10" fill="#ffffff"/>
          <rect x="15" y="14" width="2" height="10" fill="#ffffff"/>
          <rect x="23" y="14" width="2" height="10" fill="#ffffff"/>
          <rect x="4" y="24" width="24" height="4" fill="#000000"/>
          <rect x="5" y="25" width="22" height="2" fill="#808080"/>
        </svg>`,
      },
      {
        id: "backup",
        label: "Backup",
        action: "backup",
        svg: `<svg width="32" height="32" viewBox="0 0 32 32" shape-rendering="crispEdges">
          <rect x="5" y="4" width="22" height="24" fill="#000000"/>
          <rect x="6" y="5" width="20" height="22" fill="#000080"/>
          <rect x="9" y="5" width="14" height="9" fill="#c0c0c0"/>
          <rect x="17" y="6" width="4" height="7" fill="#000080"/>
          <rect x="8" y="17" width="16" height="9" fill="#ffffff"/>
          <rect x="10" y="19" width="12" height="2" fill="#808080"/>
          <rect x="10" y="22" width="10" height="2" fill="#808080"/>
        </svg>`,
      },
      {
        id: "settings",
        label: "Control Panel",
        action: "settings",
        svg: `<svg width="32" height="32" viewBox="0 0 32 32" shape-rendering="crispEdges">
          <rect x="4" y="5" width="24" height="22" fill="#000000"/>
          <rect x="5" y="6" width="22" height="20" fill="#c0c0c0"/>
          <rect x="6" y="7" width="20" height="3" fill="#000080"/>
          <rect x="8" y="12" width="16" height="3" fill="#808080"/>
          <rect x="14" y="11" width="4" height="5" fill="#ffffff"/>
          <rect x="8" y="19" width="16" height="3" fill="#808080"/>
          <rect x="18" y="18" width="4" height="5" fill="#ffffff"/>
        </svg>`,
      },
    ];

    const handleDesktopIcon = (icon: DesktopIconDef) => {
      selectedIcon.value = icon.id;
      startAction(icon.action);
    };

    const startMenuItems: StartMenuItemDef[] = [
      {
        label: "Receive Ecash / Lightning...",
        action: "receive",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="2" y="9" width="12" height="5" fill="#000"/>
          <rect x="3" y="10" width="10" height="3" fill="#fff"/>
          <rect x="7" y="1" width="2" height="6" fill="#008000"/>
          <rect x="5" y="5" width="6" height="2" fill="#008000"/>
          <rect x="6" y="7" width="4" height="1" fill="#008000"/>
          <rect x="7" y="8" width="2" height="1" fill="#008000"/>
        </svg>`,
      },
      {
        label: "Send Ecash / Lightning...",
        action: "send",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="1" y="6" width="14" height="8" fill="#000"/>
          <rect x="2" y="7" width="12" height="6" fill="#ffffc0"/>
          <rect x="3" y="8" width="2" height="1" fill="#000080"/>
          <rect x="5" y="9" width="2" height="1" fill="#000080"/>
          <rect x="7" y="10" width="2" height="1" fill="#000080"/>
          <rect x="9" y="9" width="2" height="1" fill="#000080"/>
          <rect x="11" y="8" width="2" height="1" fill="#000080"/>
          <rect x="7" y="1" width="2" height="4" fill="#b00000"/>
          <rect x="5" y="2" width="6" height="1" fill="#b00000"/>
        </svg>`,
      },
      {
        label: "Scan QR Code",
        action: "scan",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="1" y="1" width="5" height="5" fill="#000"/>
          <rect x="2" y="2" width="3" height="3" fill="#fff"/>
          <rect x="3" y="3" width="1" height="1" fill="#000"/>
          <rect x="10" y="1" width="5" height="5" fill="#000"/>
          <rect x="11" y="2" width="3" height="3" fill="#fff"/>
          <rect x="12" y="3" width="1" height="1" fill="#000"/>
          <rect x="1" y="10" width="5" height="5" fill="#000"/>
          <rect x="2" y="11" width="3" height="3" fill="#fff"/>
          <rect x="3" y="12" width="1" height="1" fill="#000"/>
          <rect x="7" y="7" width="2" height="2" fill="#000080"/>
          <rect x="10" y="10" width="2" height="2" fill="#000"/>
          <rect x="13" y="12" width="2" height="3" fill="#000"/>
          <rect x="10" y="13" width="2" height="2" fill="#000"/>
        </svg>`,
      },
      { separator: true },
      {
        label: "Mints Explorer",
        action: "mints",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="2" y="5" width="12" height="2" fill="#000"/>
          <rect x="4" y="3" width="8" height="2" fill="#808080"/>
          <rect x="6" y="1" width="4" height="2" fill="#c0c0c0"/>
          <rect x="3" y="7" width="2" height="5" fill="#c0c0c0"/>
          <rect x="7" y="7" width="2" height="5" fill="#c0c0c0"/>
          <rect x="11" y="7" width="2" height="5" fill="#c0c0c0"/>
          <rect x="2" y="12" width="12" height="2" fill="#000"/>
        </svg>`,
      },
      {
        label: "Discover Mints (Nostr)",
        action: "discover",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="4" y="2" width="8" height="12" fill="#000080"/>
          <rect x="2" y="4" width="12" height="8" fill="#000080"/>
          <rect x="5" y="3" width="6" height="10" fill="#1084d0"/>
          <rect x="3" y="5" width="10" height="6" fill="#1084d0"/>
          <rect x="4" y="5" width="3" height="3" fill="#008000"/>
          <rect x="9" y="7" width="3" height="4" fill="#008000"/>
          <rect x="7" y="3" width="2" height="2" fill="#008000"/>
        </svg>`,
      },
      {
        label: "Backup & Seed Phrase",
        action: "backup",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="2" y="1" width="12" height="14" fill="#000"/>
          <rect x="3" y="2" width="10" height="12" fill="#000080"/>
          <rect x="5" y="2" width="6" height="5" fill="#c0c0c0"/>
          <rect x="9" y="3" width="1" height="3" fill="#000080"/>
          <rect x="4" y="9" width="8" height="5" fill="#fff"/>
          <rect x="5" y="11" width="6" height="1" fill="#808080"/>
        </svg>`,
      },
      {
        label: "Nostr Wallet Connect",
        action: "nwc",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="5" y="1" width="2" height="4" fill="#808080"/>
          <rect x="9" y="1" width="2" height="4" fill="#808080"/>
          <rect x="4" y="5" width="8" height="5" fill="#000"/>
          <rect x="5" y="6" width="6" height="3" fill="#ffff00"/>
          <rect x="7" y="10" width="2" height="5" fill="#000"/>
        </svg>`,
      },
      {
        label: "Control Panel (Settings)",
        action: "settings",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="1" y="2" width="14" height="12" fill="#000"/>
          <rect x="2" y="3" width="12" height="10" fill="#c0c0c0"/>
          <rect x="3" y="4" width="10" height="2" fill="#000080"/>
          <rect x="4" y="8" width="8" height="1" fill="#808080"/>
          <rect x="6" y="7" width="2" height="3" fill="#fff"/>
          <rect x="4" y="11" width="8" height="1" fill="#808080"/>
          <rect x="9" y="10" width="2" height="3" fill="#fff"/>
        </svg>`,
      },
      {
        label: "Appearance & Themes",
        action: "appearance",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="1" y="2" width="14" height="10" fill="#000"/>
          <rect x="2" y="3" width="12" height="8" fill="#008080"/>
          <rect x="3" y="4" width="4" height="3" fill="#ffff00"/>
          <rect x="8" y="4" width="5" height="3" fill="#ff0080"/>
          <rect x="3" y="8" width="10" height="2" fill="#c0c0c0"/>
          <rect x="6" y="12" width="4" height="2" fill="#808080"/>
          <rect x="4" y="14" width="8" height="1" fill="#000"/>
        </svg>`,
      },
      { separator: true },
      {
        label: "About Cashu 98...",
        action: "about",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="3" y="1" width="10" height="14" fill="#000"/>
          <rect x="4" y="2" width="8" height="12" fill="#ffffe1"/>
          <rect x="7" y="4" width="2" height="2" fill="#000080"/>
          <rect x="7" y="7" width="2" height="5" fill="#000080"/>
        </svg>`,
      },
      {
        label: "Restart Wallet...",
        action: "reload",
        svg: `<svg width="16" height="16" viewBox="0 0 16 16" shape-rendering="crispEdges">
          <rect x="4" y="2" width="8" height="2" fill="#008000"/>
          <rect x="2" y="4" width="2" height="4" fill="#008000"/>
          <rect x="12" y="4" width="2" height="3" fill="#008000"/>
          <rect x="10" y="6" width="5" height="2" fill="#008000"/>
          <rect x="4" y="12" width="8" height="2" fill="#000080"/>
          <rect x="12" y="8" width="2" height="4" fill="#000080"/>
          <rect x="2" y="9" width="2" height="3" fill="#000080"/>
          <rect x="1" y="8" width="5" height="2" fill="#000080"/>
        </svg>`,
      },
    ];

    const menus = computed(() => [
      {
        id: "file",
        label: "File",
        items: [
          {
            label: "Receive Ecash / Lightning...",
            shortcut: "Alt+R",
            action: () => startAction("receive"),
          },
          {
            label: "Send Ecash / Lightning...",
            shortcut: "Alt+S",
            action: () => startAction("send"),
          },
          {
            label: "Scan QR Code...",
            action: () => startAction("scan"),
          },
          { separator: true },
          {
            label: "Backup & Restore...",
            action: () => startAction("backup"),
          },
          { separator: true },
          {
            label: "Refresh Wallet",
            shortcut: "F5",
            action: () => refreshWallet(),
          },
        ] as MenuItemDef[],
      },
      {
        id: "edit",
        label: "Edit",
        items: [
          {
            label: "Hide Balance",
            checked: uiStore.hideBalance,
            action: () => {
              uiStore.hideBalance = !uiStore.hideBalance;
            },
          },
          {
            label: "Use Numeric Keyboard",
            checked: settingsStore.useNumericKeyboard,
            action: () => {
              settingsStore.useNumericKeyboard =
                !settingsStore.useNumericKeyboard;
            },
          },
          {
            label: "Use ₿ Symbol (BIP-177)",
            checked: settingsStore.bip177BitcoinSymbol,
            action: () => {
              settingsStore.bip177BitcoinSymbol =
                !settingsStore.bip177BitcoinSymbol;
            },
          },
        ] as MenuItemDef[],
      },
      {
        id: "view",
        label: "View",
        items: [
          {
            label: "Wallet Home",
            action: () => router.push("/"),
          },
          {
            label: "History Tab",
            action: () =>
              ensureOnWalletThen(() => {
                uiStore.expandHistory = true;
                uiStore.tab = "history";
              }),
          },
          {
            label: "Mints Tab",
            shortcut: "Alt+M",
            action: () => openMintsTab(),
          },
          {
            label: "Discover Mints (Nostr)...",
            action: () => router.push("/discoverMints"),
          },
          { separator: true },
          {
            label: isMaximized.value
              ? "Restore Window Size"
              : "Maximize Window",
            action: () => toggleMaximize(),
          },
        ] as MenuItemDef[],
      },
      {
        id: "tools",
        label: "Tools",
        items: [
          {
            label: "Control Panel (Settings)...",
            action: () => router.push("/settings"),
          },
          {
            label: "Payment Requests...",
            action: () => router.push("/settings/payment-requests"),
          },
          {
            label: "Nostr Wallet Connect (NWC)...",
            action: () => router.push("/settings/nwc"),
          },
          {
            label: "P2PK Keys...",
            action: () => router.push("/settings/p2pk"),
          },
          {
            label: "Lightning Address (npub.cash)...",
            action: () => router.push("/settings/lightning-address"),
          },
          { separator: true },
          {
            label: "Appearance & Themes...",
            action: () => router.push("/settings/appearance"),
          },
        ] as MenuItemDef[],
      },
      {
        id: "help",
        label: "Help",
        items: [
          {
            label: "Terms of Service...",
            action: () => router.push("/terms"),
          },
          { separator: true },
          {
            label: "About Cashu 98...",
            action: () => router.push("/settings/about"),
          },
        ] as MenuItemDef[],
      },
    ]);

    const runMenuItem = (item: MenuItemDef) => {
      closeMenus();
      if (item.action) {
        item.action();
      }
    };

    return {
      isWin98,
      isMinimized,
      isMaximized,
      isDragging,
      stageRef,
      windowRef,
      windowDragStyle,
      startWindowDrag,
      startMenuOpen,
      openMenu,
      selectedIcon,
      isOffline,
      isStaging,
      uiStore,
      clockText,
      activeUnit,
      activeMintDisplay,
      mintDotClass,
      windowTitle,
      desktopIcons,
      startMenuItems,
      menus,
      closeMenus,
      toggleStartMenu,
      toggleMenu,
      toggleMaximize,
      goBack,
      refreshWallet,
      handleCloseButton,
      handleTaskItemClick,
      openMintsTab,
      startAction,
      handleDesktopIcon,
      runMenuItem,
    };
  },
});
</script>
