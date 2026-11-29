import GLib from "gi://GLib";
import Gio from "gi://Gio";
import GObject from "gi://GObject";
import Clutter from "gi://Clutter";
import St from "gi://St";
import {
  QuickMenuToggle,
  SystemIndicator,
} from "resource:///org/gnome/shell/ui/quickSettings.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import * as PopupMenu from "resource:///org/gnome/shell/ui/popupMenu.js";
import { Extension } from "resource:///org/gnome/shell/extensions/extension.js";

const AUTO_CPUFREQ_GOVERNORS = {
  default: {
    name: "Balanced",
    iconName: "power-profile-balanced-symbolic",
    mode: "default",
  },
  powersave: {
    name: "Powersave",
    iconName: "power-profile-power-saver-symbolic",
    mode: "powersave",
  },
  performance: {
    name: "Performance",
    iconName: "power-profile-performance-symbolic",
    mode: "performance",
  },
};

const PRIVILEGED_HELPER = "/usr/local/libexec/cpu-governor-switcher-privileged";
const POLKIT_RULE = "/etc/polkit-1/rules.d/49-cpu-governor-switcher.rules";
const HELPER_VERSION_MARKER = "/usr/local/libexec/cpu-governor-switcher-helper.v5";
const INSTALLED_CHARGE_HELPER = "/usr/local/libexec/cpu-governor-switcher-charge";
const CHARGE_READY_MARKER = "/var/lib/cpu-governor-switcher/charge-ready.v5";
const CHARGE_UDEV_RULE = "/usr/local/lib/udev/rules.d/99-cpu-governor-switcher-charge.rules";
const LOCAL_PRIVILEGED_HELPER = "scripts/cpu-governor-switcher-privileged";
const LOCAL_CHARGE_HELPER = "scripts/charge-threshold";
const CHARGE_ACCESS_DENIED = 77;

const RETRY_DELAY = 1000;
const MAX_RETRIES = 3;
const CONTROL_UPDATE_DEBOUNCE_MS = 180;
const CHARGE_APPLY_MONITOR_INTERVAL_MS = 250;
const CHARGE_STATUS_POLL_INTERVAL_US = 500_000;
const CHARGE_EVENT_LOOP_MAX_DELAY_US = 400_000;
const CHARGE_SETTLE_WINDOW_US = 1_500_000;
const CHARGE_APPLY_TIMEOUT_US = 30_000_000;

const GovernorToggle = GObject.registerClass(
  {
    Properties: {
      "active-governor": GObject.ParamSpec.string(
        "active-governor",
        "Active Governor",
        "The currently active CPU governor",
        GObject.ParamFlags.READWRITE,
        null
      ),
    },
  },
  class GovernorToggle extends QuickMenuToggle {
    _init(path, onStateChanged) {
      super._init({ title: "CPU Governor" });

      this._governorItems = new Map();
      this._activeGovernor = null;
      this._retryTimeoutId = null;
      this._governorDebounceTimeoutId = null;
      this._governorPendingRequest = null;
      this._governorCommandInFlight = false;
      this._chargeRefreshTimeoutId = null;
      this._chargeCommandInFlight = false;
      this._chargeApplyMonitorTimeoutId = null;
      this._chargeApplyGeneration = 0;
      this._chargeApplyStatusCheckInFlight = false;
      this._chargeApplyFailed = false;
      this._chargeStatusKnown = false;
      this._chargeStatusError = false;
      this._chargeAccessLost = false;
      this._chargeStatusMessage = null;
      this._chargeDraftValue = null;
      this._chargeEnabled = false;
      this._chargeValue = 80;
      this._pluggedIn = false;
      this._chargeAppliedValue = 80;
      this._chargeAppliedEnabled = false;
      this._onStateChanged = onStateChanged;
      this._path = path;
      this.headerIcon = Gio.icon_new_for_string(
        `${this._path}/ico/processor-symbolic.svg`
      );
      this._governorSection = new PopupMenu.PopupMenuSection();
      this.menu.addMenuItem(this._governorSection);
      this.menu.setHeader(this.headerIcon, "CPU Governor");
      this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
      this._addGovernorToggles(Object.keys(AUTO_CPUFREQ_GOVERNORS));
      this.connect("clicked", () => this._activateGovernor("default"));
      this._addChargeControls();
      this._fetchCurrentGovernor();
      this._fetchChargeThreshold();
    }

    _fetchCurrentGovernor() {
      console.log("EXTENSION:Fetching current governor");
      this._executeCommandWithRetry(
        ["auto-cpufreq", "--get-state"],
        (stdout) => {
          let found = false;
          let sanitizedStdout = stdout.trim();
          if (Object.keys(AUTO_CPUFREQ_GOVERNORS).includes(sanitizedStdout)) {
            this._setActiveGovernor(sanitizedStdout);
            found = true;
          }else{
            console.error(
              "Governor unknown, governor set to default"
            );
            this._setActiveGovernor("default");
          }
        },
        () => {
          console.error(
            "Failed to fetch current governor after multiple attempts"
          );
          this._setActiveGovernor("default");
        }
      );
    }

    _executeCommand(command, onSuccess, onFailure) {
      try {
        const proc = Gio.Subprocess.new(
          command,
          Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );

        proc.communicate_utf8_async(null, null, (proc, res) => {
          try {
            const [, stdout, stderr] = proc.communicate_utf8_finish(res);
            if (proc.get_successful()) {
              onSuccess(stdout);
            } else {
              const status = proc.get_if_exited() ? proc.get_exit_status() : null;
              onFailure(stderr?.trim() || "The command failed.", status);
            }
          } catch (e) {
            onFailure(e.message);
          }
        });
      } catch (e) {
        onFailure(e.message);
      }
    }

    _executeCommandWithRetry(command, onSuccess, onFailure, retryCount = 0) {
      try {
        let proc = Gio.Subprocess.new(
          command,
          Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );

        proc.communicate_utf8_async(null, null, (proc, res) => {
          try {
            let [ok, stdout, stderr] = proc.communicate_utf8_finish(res);
            if (ok) {

              onSuccess(stdout);
            } else if (retryCount < MAX_RETRIES) {
              this._clearRetryTimeout();
              this._retryTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                RETRY_DELAY,
                () => {
                  this._executeCommandWithRetry(
                    command,
                    onSuccess,
                    onFailure,
                    retryCount + 1
                  );
                  this._retryTimeoutId = null;
                  return GLib.SOURCE_REMOVE;
                }
              );
            } else {
              onFailure();
            }
          } catch (e) {
            onFailure();
          }
        });
      } catch (e) {
        onFailure();
      }
    }

    _clearRetryTimeout() {
      if (this._retryTimeoutId !== null) {
        GLib.source_remove(this._retryTimeoutId);
        this._retryTimeoutId = null;
      }
    }

    _addGovernorToggles(governors) {
      for (const governor of governors) {
        const params = AUTO_CPUFREQ_GOVERNORS[governor];
        const item = new PopupMenu.PopupImageMenuItem(
          params.name,
          params.iconName
        );
        item.connect("activate", () => {
          console.log(`Activating governor: ${governor}`);
          this._activateGovernor(governor);
        });
        this._governorItems.set(governor, item);
        this._governorSection.addMenuItem(item);
      }
    }

    _activateGovernor(governor) {
      if (!AUTO_CPUFREQ_GOVERNORS[governor])
        return;

      this._governorPendingRequest = governor;
      if (this._governorDebounceTimeoutId !== null)
        GLib.source_remove(this._governorDebounceTimeoutId);
      this._governorDebounceTimeoutId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        CONTROL_UPDATE_DEBOUNCE_MS,
        () => {
          this._governorDebounceTimeoutId = null;
          this._runPendingGovernor();
          return GLib.SOURCE_REMOVE;
        }
      );
    }

    _runPendingGovernor() {
      if (this._governorCommandInFlight || this._governorDebounceTimeoutId !== null ||
          this._governorPendingRequest === null)
        return;

      const governor = this._governorPendingRequest;
      this._governorPendingRequest = null;
      if (governor === this._activeGovernor)
        return;

      this._governorCommandInFlight = true;
      this._executePrivilegedCommand(
        ["governor", AUTO_CPUFREQ_GOVERNORS[governor].mode],
        () => {
          this._governorCommandInFlight = false;
          this._setActiveGovernor(governor);
          this._runPendingGovernor();
        },
        (error) => {
          this._governorCommandInFlight = false;
          console.warn(`Failed to switch to ${AUTO_CPUFREQ_GOVERNORS[governor].name}: ${error || "unknown error"}`);
          this._runPendingGovernor();
        }
      );
    }

    _executePrivilegedCommand(args, onSuccess, onFailure) {
      const command = this._privilegedHelperIsCurrent()
        ? ["pkexec", PRIVILEGED_HELPER, ...args]
        : ["pkexec", `${this._path}/${LOCAL_PRIVILEGED_HELPER}`, "setup", ...args];
      this._executeCommand(command, onSuccess, (error) => {
        onFailure(error || "Administrator authentication was canceled or permission setup failed.");
      });
    }

    _privilegedHelperIsCurrent() {
      if (!GLib.file_test(PRIVILEGED_HELPER, GLib.FileTest.IS_EXECUTABLE) ||
          !GLib.file_test(POLKIT_RULE, GLib.FileTest.IS_REGULAR))
        return false;

      try {
        const decoder = new TextDecoder();
        const read = (path) => decoder.decode(GLib.file_get_contents(path)[1]);
        const uid = Gio.Credentials.new().get_unix_user();
        return read(HELPER_VERSION_MARKER).trim() === `${uid}` &&
          read(PRIVILEGED_HELPER) === read(`${this._path}/${LOCAL_PRIVILEGED_HELPER}`) &&
          read(INSTALLED_CHARGE_HELPER) === read(`${this._path}/${LOCAL_CHARGE_HELPER}`);
      } catch {
        return false;
      }
    }

    _addChargeControls() {
      this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
      this.menu.addMenuItem(new PopupMenu.PopupMenuItem("Charge threshold", { reactive: false }));

      this._chargeOptionButtons = new Map();
      this._chargeOptionRow = new St.BoxLayout({
        style_class: "charge-option-row",
        x_expand: true,
      });

      for (const [label, value] of [["50%", 50], ["80%", 80], ["Off", 100]]) {
        const button = new St.Button({
          label,
          style_class: "button charge-option-button",
          toggle_mode: true,
          x_expand: true,
          can_focus: true,
          accessible_name: value === 100 ? "Disable charge limit" : `Set charge limit to ${label}`,
        });
        button.connect("clicked", () => this._selectChargeValue(value));
        this._chargeOptionButtons.set(value, button);
        this._chargeOptionRow.add_child(button);
      }

      const optionsItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
      optionsItem.add_child(this._chargeOptionRow);
      this.menu.addMenuItem(optionsItem);

      this._chargeStatusLabel = new St.Label({
        text: "",
        style_class: "charge-status-label",
      });
      this._chargeStatusItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
      this._chargeStatusItem.add_child(this._chargeStatusLabel);
      this._chargeStatusItem.visible = false;
      this.menu.addMenuItem(this._chargeStatusItem);

      this._chargeApplyLabel = new St.Label({ text: "Apply" });
      const applyContents = new St.BoxLayout({
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
      });
      applyContents.add_child(this._chargeApplyLabel);
      this._chargeApplyButton = new St.Button({
        style_class: "button charge-apply-button",
        x_expand: true,
        can_focus: true,
        accessible_name: "Apply charge threshold",
        child: applyContents,
      });
      this._chargeApplyButton.connect("clicked", () => this._applyChargeThreshold());
      const applyItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
      applyItem.add_child(this._chargeApplyButton);
      this.menu.addMenuItem(applyItem);

      this._updateChargeControls();
    }

    _selectChargeValue(value) {
      if (!this._chargeControlsAvailable || this._chargeCommandInFlight)
        return;

      this._chargeDraftValue = value;
      this._chargeStatusMessage = null;
      this._updateChargeControls();
    }

    _chargeDraftIsApplied() {
      if (this._chargeDraftValue === null)
        return true;
      if (this._chargeAccessLost || this._chargeApplyFailed)
        return false;
      if (this._chargeDraftValue === 100)
        return !this._chargeAppliedEnabled;
      return this._chargeAppliedEnabled && this._chargeDraftValue === this._chargeAppliedValue;
    }

    get _chargeControlsAvailable() {
      return this._chargeStatusKnown || this._chargeAccessLost;
    }

    _updateChargeControls() {
      const dirty = !this._chargeDraftIsApplied();
      for (const [value, button] of this._chargeOptionButtons) {
        button.checked = value === this._chargeDraftValue;
        button.reactive = this._chargeControlsAvailable && !this._chargeCommandInFlight;
        button.can_focus = button.reactive;
      }

      this._chargeStatusLabel.text = this._chargeStatusMessage ?? (
        this._chargeStatusError ? "Charge limit unavailable" : ""
      );
      this._chargeStatusItem.visible = this._chargeStatusLabel.text !== "";

      this._chargeApplyButton.reactive = this._chargeControlsAvailable && dirty && !this._chargeCommandInFlight;
      this._chargeApplyButton.can_focus = this._chargeApplyButton.reactive;
      this._chargeApplyButton.opacity = this._chargeCommandInFlight || this._chargeApplyButton.reactive ? 255 : 128;
      this._chargeApplyLabel.text = this._chargeCommandInFlight ? "Applying" : "Apply";
      this._chargeApplyButton.accessible_name = this._chargeCommandInFlight
        ? "Applying charge threshold"
        : "Apply charge threshold";
    }

    _setChargeApplying(applying) {
      this._chargeCommandInFlight = applying;
      this._updateChargeControls();
    }

    _applyChargeThreshold() {
      if (!this._chargeControlsAvailable || this._chargeCommandInFlight ||
          this._chargeDraftValue === null || this._chargeDraftIsApplied())
        return;

      const value = this._chargeDraftValue;
      const generation = ++this._chargeApplyGeneration;
      this._chargeStatusMessage = null;
      this._setChargeApplying(true);
      this._executeChargeCommand(
        ["charge-set", `${value}`],
        () => {
          if (generation !== this._chargeApplyGeneration)
            return;
          this._monitorChargeApply(value, generation);
        },
        (error) => {
          if (generation !== this._chargeApplyGeneration)
            return;
          this._chargeApplyFailed = true;
          this._chargeStatusMessage = "Could not apply. Try again.";
          console.warn(`Failed to apply charge threshold: ${error || "unknown error"}`);
          this._setChargeApplying(false);
        }
      );
    }

    _monitorChargeApply(expectedValue, generation) {
      const startedAt = GLib.get_monotonic_time();
      let expectedTickAt = startedAt + CHARGE_APPLY_MONITOR_INTERVAL_MS * 1000;
      let lastStatusCheckAt = 0;
      let stableSince = null;
      let hardwareConfirmed = false;
      let hardwareConfirmationReads = 0;
      let pluggedIn = this._pluggedIn;
      this._chargeApplyStatusCheckInFlight = false;

      this._chargeApplyMonitorTimeoutId = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT,
        CHARGE_APPLY_MONITOR_INTERVAL_MS,
        () => {
          if (generation !== this._chargeApplyGeneration || !this._chargeCommandInFlight) {
            this._chargeApplyMonitorTimeoutId = null;
            return GLib.SOURCE_REMOVE;
          }

          const now = GLib.get_monotonic_time();
          const tickDelay = now - expectedTickAt;
          expectedTickAt = now + CHARGE_APPLY_MONITOR_INTERVAL_MS * 1000;
          if (tickDelay > CHARGE_EVENT_LOOP_MAX_DELAY_US)
            stableSince = null;

          if (now - startedAt >= CHARGE_APPLY_TIMEOUT_US) {
            this._chargeApplyMonitorTimeoutId = null;
            this._finishChargeApply(generation, false);
            return GLib.SOURCE_REMOVE;
          }

          if (!hardwareConfirmed && !this._chargeApplyStatusCheckInFlight &&
              now - lastStatusCheckAt >= CHARGE_STATUS_POLL_INTERVAL_US) {
            lastStatusCheckAt = now;
            this._chargeApplyStatusCheckInFlight = true;
            this._executeCommand(
              ["/bin/sh", `${this._path}/${LOCAL_CHARGE_HELPER}`, "charge-status"],
              (stdout) => {
                if (generation !== this._chargeApplyGeneration || !this._chargeCommandInFlight)
                  return;

                this._chargeApplyStatusCheckInFlight = false;
                try {
                  const status = JSON.parse(stdout);
                  if (Number(status.threshold) === expectedValue)
                    hardwareConfirmationReads++;
                  else
                    hardwareConfirmationReads = 0;
                  hardwareConfirmed = hardwareConfirmationReads >= 2;
                  pluggedIn = Boolean(status.plugged);
                  if (!hardwareConfirmed)
                    stableSince = null;
                } catch (e) {
                  hardwareConfirmed = false;
                  hardwareConfirmationReads = 0;
                  stableSince = null;
                }
              },
              () => {
                if (generation !== this._chargeApplyGeneration || !this._chargeCommandInFlight)
                  return;

                this._chargeApplyStatusCheckInFlight = false;
                hardwareConfirmed = false;
                hardwareConfirmationReads = 0;
                stableSince = null;
              }
            );
          }

          if (hardwareConfirmed) {
            if (stableSince === null)
              stableSince = now;
            if (now - stableSince >= CHARGE_SETTLE_WINDOW_US) {
              this._chargeApplyMonitorTimeoutId = null;
              this._setPluggedIn(pluggedIn);
              this._finishChargeApply(generation, true, expectedValue);
              return GLib.SOURCE_REMOVE;
            }
          } else {
            stableSince = null;
          }

          return GLib.SOURCE_CONTINUE;
        }
      );
    }

    _finishChargeApply(generation, confirmed, value = null) {
      if (generation !== this._chargeApplyGeneration)
        return;

      if (this._chargeApplyMonitorTimeoutId !== null) {
        GLib.source_remove(this._chargeApplyMonitorTimeoutId);
        this._chargeApplyMonitorTimeoutId = null;
      }
      this._chargeApplyStatusCheckInFlight = false;
      this._chargeApplyFailed = !confirmed;

      if (confirmed) {
        this._chargeAppliedEnabled = value < 100;
        if (value < 100) {
          this._chargeAppliedValue = value;
          this._chargeValue = value;
        }
        this._chargeAccessLost = false;
        this._chargeStatusError = false;
        this._chargeStatusMessage = null;
        this._setChargeEnabled(value < 100);
      } else {
        this._chargeStatusMessage = "Could not confirm the hardware update. Try again.";
      }

      this._setChargeApplying(false);
      if (confirmed)
        this._fetchChargeThreshold();
    }

    _fetchChargeThreshold() {
      this._executeCommand(
        ["/bin/sh", `${this._path}/${LOCAL_CHARGE_HELPER}`, "charge-status"],
        (stdout) => {
          if (this._chargeCommandInFlight)
            return;

          try {
            const status = JSON.parse(stdout);
            const value = Number(status.threshold);
            if (!Number.isInteger(value) || value < 0 || value > 100)
              throw new Error("Invalid charge threshold response");

            const draftNeedsApply = !this._chargeDraftIsApplied();
            const thresholdEnabled = value < 100;
            if (thresholdEnabled) {
              this._chargeAppliedValue = value;
              this._chargeValue = value;
            }
            this._chargeAppliedEnabled = thresholdEnabled;
            if (!draftNeedsApply)
              this._chargeDraftValue = thresholdEnabled
                ? ([50, 80].includes(value) ? value : null)
                : 100;
            this._chargeStatusKnown = true;
            this._chargeAccessLost = false;
            this._chargeStatusError = false;
            this._chargeStatusMessage = null;
            this._setPluggedIn(Boolean(status.plugged));
            this._setChargeEnabled(thresholdEnabled);
            this._updateChargeControls();
            this._scheduleChargeRefresh();
          } catch (e) {
            this._showChargeError(e.message);
          }
        },
        (error, status) => this._showChargeError(error, status)
      );
    }

    _executeChargeCommand(args, onSuccess, onFailure) {
      const chargeHelper = ["/bin/sh", `${this._path}/${LOCAL_CHARGE_HELPER}`];
      const command = [...chargeHelper, ...args];
      const generation = this._chargeApplyGeneration;
      const recover = (onRecovered) => {
        if (generation !== this._chargeApplyGeneration)
          return;

        const recovery = this._privilegedHelperIsCurrent()
          ? ["pkexec", PRIVILEGED_HELPER, "repair-charge"]
          : ["pkexec", `${this._path}/${LOCAL_PRIVILEGED_HELPER}`, "setup"];
        this._executeCommand(recovery, onRecovered, onFailure);
      };
      const apply = (mayRepair = true) => {
        if (generation !== this._chargeApplyGeneration)
          return;

        this._executeCommand(command, onSuccess, (error, status) => {
          if (mayRepair && status === CHARGE_ACCESS_DENIED)
            recover(() => apply(false));
          else
            onFailure(error);
        });
      };

      if (this._privilegedHelperIsCurrent() &&
          GLib.file_test(CHARGE_UDEV_RULE, GLib.FileTest.IS_REGULAR) &&
          GLib.file_test(CHARGE_READY_MARKER, GLib.FileTest.IS_REGULAR)) {
        apply();
        return;
      }

      // Avoid requesting setup when the battery has no charge thresholds.
      const recoverThenApply = () => recover(() => apply());
      this._executeCommand(
        [...chargeHelper, "charge-check"],
        recoverThenApply,
        (error, status) => {
          if (status === CHARGE_ACCESS_DENIED)
            recoverThenApply();
          else
            onFailure(error);
        }
      );
    }

    _setChargeEnabled(enabled) {
      if (this._chargeEnabled === enabled)
        return;
      this._chargeEnabled = enabled;
      this._onStateChanged?.();
    }

    _setPluggedIn(pluggedIn) {
      if (this._pluggedIn === pluggedIn)
        return;
      this._pluggedIn = pluggedIn;
      this._onStateChanged?.();
    }

    _scheduleChargeRefresh() {
      if (this._chargeRefreshTimeoutId !== null)
        return;
      this._chargeRefreshTimeoutId = GLib.timeout_add_seconds(
        GLib.PRIORITY_DEFAULT,
        30,
        () => {
          this._fetchChargeThreshold();
          return GLib.SOURCE_CONTINUE;
        }
      );
    }

    _showChargeError(error, status) {
      if (this._chargeCommandInFlight)
        return;

      this._chargeStatusError = true;
      this._chargeAccessLost = status === CHARGE_ACCESS_DENIED;
      if (this._chargeAccessLost) {
        this._chargeStatusMessage = "Select a charge limit and apply to restore access.";
        this._scheduleChargeRefresh();
      } else {
        this._chargeStatusMessage = this._chargeStatusKnown
          ? "Could not refresh charge limit"
          : null;
      }
      this._updateChargeControls();
      console.warn(`Charge threshold unavailable: ${error || "permission setup or battery support is missing."}`);
    }

    _setActiveGovernor(governor) {
      if (AUTO_CPUFREQ_GOVERNORS[governor]) {
        this._activeGovernor = governor;
        this.notify("active-governor");
        this._sync();
        this._onStateChanged?.();
      }
    }

    get activeGovernor() {
      return this._activeGovernor;
    }

    get chargeEnabled() {
      return this._chargeEnabled;
    }

    get pluggedIn() {
      return this._pluggedIn;
    }

    get chargeValue() {
      return this._chargeValue;
    }

    _sync() {
      const params = AUTO_CPUFREQ_GOVERNORS[this._activeGovernor];
      if (!params) return;
      for (const [governor, item] of this._governorItems) {
        item.setOrnament(
          governor === this._activeGovernor
            ? PopupMenu.Ornament.CHECK
            : PopupMenu.Ornament.NONE
        );
      }
      this.set({ subtitle: params.name, iconName: params.iconName });
      this.checked = this._activeGovernor !== "default";
    }

    destroy() {
      this._clearRetryTimeout();
      if (this._governorDebounceTimeoutId !== null) {
        GLib.source_remove(this._governorDebounceTimeoutId);
        this._governorDebounceTimeoutId = null;
      }
      if (this._chargeRefreshTimeoutId !== null) {
        GLib.source_remove(this._chargeRefreshTimeoutId);
        this._chargeRefreshTimeoutId = null;
      }
      if (this._chargeApplyMonitorTimeoutId !== null) {
        GLib.source_remove(this._chargeApplyMonitorTimeoutId);
        this._chargeApplyMonitorTimeoutId = null;
      }
      this._chargeApplyGeneration++;
      super.destroy();
    }
  }
);

export const Indicator = GObject.registerClass(
  class Indicator extends SystemIndicator {
    _init(path) {
      super._init();
      this._indicator = this._addIndicator();
      this._indicator.icon_name = "cpu-symbolic";
      this._chargeIndicator = this._addIndicator();
      this._chargeIndicator.gicon = Gio.icon_new_for_string(`${path}/ico/plug-symbolic.svg`);
      this._chargeIndicator.visible = false;
      this._toggle = new GovernorToggle(path, this._updateIcon.bind(this));
      this.quickSettingsItems.push(this._toggle);
      this._updateIcon();
    }
    _updateIcon() {
      const activeGovernor = this._toggle.activeGovernor;
      if (activeGovernor && activeGovernor !== "default" && AUTO_CPUFREQ_GOVERNORS[activeGovernor]) {
        const params = AUTO_CPUFREQ_GOVERNORS[activeGovernor];
        this._indicator.icon_name = params.iconName;
        this._indicator.visible = true;
      } else {
        this._indicator.visible = false;
      }

      const showChargeLimit = this._toggle.chargeEnabled && this._toggle.pluggedIn;
      this._chargeIndicator.visible = showChargeLimit;
    }
  }
);

export default class AutoCpufreqSwitcherExtension extends Extension {
  enable() {
    this._indicator = new Indicator(this.path);
    Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
  }
  disable() {
    if (this._indicator) {
      this._indicator.quickSettingsItems.forEach((item) => {
        item.destroy();
      });
      const parent = this._indicator.get_parent();
      if (parent) {
        parent.remove_child(this._indicator);
      }
      this._indicator.destroy();
      this._indicator = null;
    }
  }
}
