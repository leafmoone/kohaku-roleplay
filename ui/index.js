import { defineAsyncComponent } from "vue";
import { defineExtension } from "@kohakuterrarium/ui-sdk";

import { importUiModule, setActiveExtensionHandle } from "./src/readerState.js";

export default defineExtension((kt) => {
  setActiveExtensionHandle(kt);
  if (typeof kt.onDispose === "function") {
    kt.onDispose(() => {
      setActiveExtensionHandle(null);
    });
  }

  const CardLibraryView = defineAsyncComponent(() =>
    importUiModule(kt, "src/CardLibraryView.js", () => import("./src/CardLibraryView.js")).then(
      (mod) => mod.CardLibraryView,
    ),
  );
  const ChoiceBlock = defineAsyncComponent(() =>
    importUiModule(kt, "src/ChoiceBlock.js", () => import("./src/ChoiceBlock.js")).then(
      (mod) => mod.ChoiceBlock,
    ),
  );
  const DiceBlock = defineAsyncComponent(() =>
    importUiModule(kt, "src/DiceBlock.js", () => import("./src/DiceBlock.js")).then(
      (mod) => mod.DiceBlock,
    ),
  );
  const NovelBookPanel = defineAsyncComponent(() =>
    importUiModule(kt, "src/NovelBookPanel.js", () => import("./src/NovelBookPanel.js")).then(
      (mod) => mod.NovelBookPanel,
    ),
  );
  const NovelReaderView = defineAsyncComponent(() =>
    importUiModule(kt, "src/NovelReaderView.js", () => import("./src/NovelReaderView.js")).then(
      (mod) => mod.NovelReaderView,
    ),
  );
  const PresetLibraryView = defineAsyncComponent(() =>
    importUiModule(kt, "src/PresetLibraryView.js", () => import("./src/PresetLibraryView.js")).then(
      (mod) => mod.PresetLibraryView,
    ),
  );
  const RoleplayDockPanel = defineAsyncComponent(() =>
    importUiModule(kt, "src/RoleplayDockPanel.js", () => import("./src/RoleplayDockPanel.js")).then(
      (mod) => mod.RoleplayDockPanel,
    ),
  );
  const WorldbookLibraryView = defineAsyncComponent(() =>
    importUiModule(
      kt,
      "src/WorldbookLibraryView.js",
      () => import("./src/WorldbookLibraryView.js"),
    ).then((mod) => mod.WorldbookLibraryView),
  );

  const SettingsLibrary = {
    name: "RoleplaySettingsLibrary",
    components: { CardLibraryView },
    template: `
      <div class="ktrp-stack">
        <CardLibraryView mode="settings" />
        <p class="ktrp-muted" data-testid="kt-rp-kt-attribution">
          Built for <a href="https://github.com/Kohaku-Lab/KohakuTerrarium" target="_blank" rel="noopener noreferrer">KohakuTerrarium</a>
        </p>
      </div>
    `,
  };

  const StudioLibraryTab = {
    name: "RoleplayStudioTab",
    components: { CardLibraryView },
    template: `<div class="ktrp-tab-shell"><CardLibraryView mode="tab" /></div>`,
  };

  const WorldbookLibraryTab = {
    name: "RoleplayWorldbooksTab",
    components: { WorldbookLibraryView },
    template: `<div class="ktrp-tab-shell"><WorldbookLibraryView /></div>`,
  };

  const PresetLibraryTab = {
    name: "RoleplayPresetsTab",
    components: { PresetLibraryView },
    template: `<div class="ktrp-tab-shell"><PresetLibraryView /></div>`,
  };

  const NovelReaderTab = {
    name: "RoleplayNovelReaderTab",
    components: { NovelReaderView },
    template: `<div class="ktrp-tab-shell ktrp-tab-shell--reader"><NovelReaderView /></div>`,
  };

  const NovelBookSurface = {
    name: "RoleplayNovelBookSurface",
    components: { NovelBookPanel },
    template: `<NovelBookPanel />`,
  };

  const RoleplaySurface = {
    name: "RoleplaySurface",
    components: { RoleplayDockPanel },
    template: `<RoleplayDockPanel />`,
  };

  kt.registerSettingsSection("library", SettingsLibrary);
  kt.registerTab("studio", StudioLibraryTab);
  kt.registerTab("worldbooks", WorldbookLibraryTab);
  kt.registerTab("presets", PresetLibraryTab);
  kt.registerTab("novel-reader", NovelReaderTab);
  kt.registerPanel("novel-book", NovelBookSurface);
  kt.registerPanel("roleplay", RoleplaySurface);
  kt.registerMessageRenderer("choices", ChoiceBlock);
  kt.registerMessageRenderer("dice", DiceBlock);
});
