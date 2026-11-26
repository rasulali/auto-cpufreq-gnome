# Auto-cpufreq GNOME

A GNOME Shell Quick Settings extension for changing auto-cpufreq modes and setting a supported laptop battery charge limit.

## Features

- Switch between Balanced, Powersave, and Performance modes.
- Set a battery charge limit to 50%, 80%, or Off.
- Show charge status when the battery supports charge thresholds.
- Install the required system permissions on first use through administrator authentication.

Charge controls require `charge_control_end_threshold` or `charge_stop_threshold` in the battery's sysfs interface. Governor switching requires [auto-cpufreq](https://github.com/AdnanHodzic/auto-cpufreq).

## Credits

This fork is based on [EBendinelli/auto-cpufreq-switcher](https://github.com/EBendinelli/auto-cpufreq-switcher). The fork is maintained at [rasulali/auto-cpufreq-gnome](https://github.com/rasulali/auto-cpufreq-gnome).
