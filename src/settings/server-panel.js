const { Notice, Setting } = require("obsidian");
const { getToolDefinitions } = require("../tools/tool-catalog");
const { READ_ONLY_TOOL_NAMES } = require("../tools/definitions");
const { saveSetting } = require("./save-setting");
const { t } = require("../shared/i18n");

function serverPanel(el, plugin, redraw) {
  const controller = plugin.localMcpServer;
  new Setting(el).setName(t("settings.server.heading")).setHeading();
  el.createDiv({ cls: "llms-notice", text: t("settings.server.notice") });
  if (!controller) {
    el.createDiv({ cls: "llms-error", text: t("settings.server.unavailable") });
    return;
  }
  const selected = plugin.settings.localMcpTools;
  if (!Array.isArray(selected) || selected.some(name => !READ_ONLY_TOOL_NAMES.includes(name)) ||
      new Set(selected).size !== selected.length) {
    el.createDiv({ cls: "llms-error", text: t("settings.server.invalidToolSettings") });
    return;
  }
  const state = controller.state();
  for (const definition of getToolDefinitions().filter(item => READ_ONLY_TOOL_NAMES.includes(item.function.name))) {
    const { name, description } = definition.function;
    new Setting(el).setName(name).setDesc(description).addToggle(toggle => toggle
      .setValue(selected.includes(name)).setDisabled(state.running).onChange(async enabled => {
        const previous = plugin.settings.localMcpTools;
        const next = enabled ? [...previous, name] : previous.filter(item => item !== name);
        try { await saveSetting(plugin, "localMcpTools", next); }
        catch (error) {
          toggle.setValue(!enabled);
          new Notice(t("settings.server.toolSelectionNotSaved", { error: error.message }), 10000);
        }
      }));
  }
  const control = new Setting(el).setName(state.running ? t("settings.server.statusRunning") : t("settings.server.statusStopped"))
    .setDesc(state.running ? t("settings.server.endpointDesc", { url: state.url }) : t("settings.server.stoppedDesc"));
  control.addButton(button => button.setButtonText(state.running ? t("settings.server.stopButton") : t("settings.server.startButton"))
    .onClick(async () => {
      button.setDisabled(true);
      try {
        if (state.running) await controller.stop();
        else await controller.start();
        redraw();
      } catch (error) {
        button.setDisabled(false);
        new Notice(state.running
          ? t("settings.server.stopFailed", { error: error.message })
          : t("settings.server.startFailed", { error: error.message }), 10000);
      }
    }));
  if (state.running) {
    let input;
    new Setting(el).setName(t("settings.server.credentialName"))
      .setDesc(t("settings.server.credentialDesc"))
      .addText(text => {
        input = text.inputEl;
        input.type = "password";
        input.readOnly = true;
        text.setValue(state.token);
      })
      .addButton(button => button.setButtonText(t("settings.server.showCredential")).onClick(() => {
        const hidden = input.type === "password";
        input.type = hidden ? "text" : "password";
        button.setButtonText(hidden ? t("settings.server.hideCredential") : t("settings.server.showCredential"));
      }));
  }
}

module.exports = { serverPanel };
