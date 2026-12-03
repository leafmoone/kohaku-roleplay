import { defineAsyncComponent } from "vue";
import { defineExtension } from "@kohakuterrarium/ui-sdk";

const CardLibraryView = defineAsyncComponent(() =>
  import("./src/CardLibraryView.js").then((mod) => mod.CardLibraryView),
);
const ChoiceBlock = defineAsyncComponent(() =>
  import("./src/ChoiceBlock.js").then((mod) => mod.ChoiceBlock),
);
const DiceBlock = defineAsyncComponent(() =>
  import("./src/DiceBlock.js").then((mod) => mod.DiceBlock),
);
const NovelBookPanel = defineAsyncComponent(() =>
  import("./src/NovelBookPanel.js").then((mod) => mod.NovelBookPanel),
);
const NovelReaderView = defineAsyncComponent(() =>
  import("./src/NovelReaderView.js").then((mod) => mod.NovelReaderView),
);
const PresetLibraryView = defineAsyncComponent(() =>
  import("./src/PresetLibraryView.js").then((mod) => mod.PresetLibraryView),
);
const RoleplayDockPanel = defineAsyncComponent(() =>
  import("./src/RoleplayDockPanel.js").then((mod) => mod.RoleplayDockPanel),
);
const RoleplayMiniPanel = defineAsyncComponent(() =>
  import("./src/RoleplayMiniPanel.js").then((mod) => mod.RoleplayMiniPanel),
);
const WorldbookLibraryView = defineAsyncComponent(() =>
  import("./src/WorldbookLibraryView.js").then((mod) => mod.WorldbookLibraryView),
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

export const NovelBookSurface = {
  name: "RoleplayNovelBookSurface",
  components: { NovelBookPanel },
  template: `<NovelBookPanel />`,
};

export const RoleplaySurface = {
  name: "RoleplaySurface",
  components: { RoleplayDockPanel },
  template: `<RoleplayDockPanel />`,
};

export const RoleplayMiniSurface = {
  name: "RoleplayMiniSurface",
  components: { RoleplayMiniPanel },
  template: `<RoleplayMiniPanel />`,
};

export default defineExtension((kt) => {
  kt.registerSettingsSection("library", SettingsLibrary);
  kt.registerTab("studio", StudioLibraryTab);
  kt.registerTab("worldbooks", WorldbookLibraryTab);
  kt.registerTab("presets", PresetLibraryTab);
  kt.registerTab("novel-reader", NovelReaderTab);
  kt.registerPanel("novel-book", NovelBookSurface);
  kt.registerPanel("roleplay", RoleplaySurface);
  kt.registerPanel("gameplay", RoleplayMiniSurface);
  kt.registerMessageRenderer("choices", ChoiceBlock);
  kt.registerMessageRenderer("dice", DiceBlock);
});
