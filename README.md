# Prusa Connect HA cards

Home Assistant dashboard cards for the printers of **Prusa Connect Local**, Prusa's on-premise
Prusa Connect server, through the [Prusa Connect (on-premise) integration](https://github.com/prusa3d/prusa-connect-homeassistant).

They don't work with Prusa's cloud service (connect.prusa3d.com), and they aren't made or supported
by Prusa Research.

The cards find your printers themselves. Add or remove a printer in Prusa Connect and they follow,
with nothing to set up per printer.

![The printers card](docs/printers.png)

![The queues view](docs/queues.png)

On a phone:

<p>
  <img src="docs/printers-phone.png" alt="The printers card on a phone" width="300">
  <img src="docs/queues-phone.png" alt="The queues view on a phone" width="300">
</p>

## What's in it

- **`custom:pcl-printers-card`**: every printer on one card, one at a time or all at once. For each
  printer:
  - its state and the job it's printing, with progress and time left
  - its readings (bed, chamber, speed, flow, fans)
  - every tool, with its material and color, nozzle and temperature
  - the prompt it shows while it waits for you (a filament runout, a filter reminder), with buttons to
    answer it
  - the objects of the print on the bed, drawn from their outlines, with a button to cancel any one of
    them while it prints, as Prusa Connect's printer page does
  - Pause, Resume and Stop while it prints; Set ready and Print next while it's idle
  - its print queue on a timeline, with buttons to reorder or remove files
  - its recent prints, and its camera
- **`custom:pcl-queue-card`**: every printer's print queue on one timeline, as the queue page of
  Prusa Connect's simple-queue extension shows it. Open a printer to see its files and queue controls.
- **`custom:pcl-queue`**: a view that holds the queue card across the whole width.

A part of a card appears only when the integration gives the entities it needs. Recent prints need
the integration's *Last print* sensor, the prompt its *Prompt* sensor, the objects its *Objects*
sensor, and the queue its *Queue* sensor and the
[simple-queue](https://github.com/prusa3d/prusa-connect/tree/main/extensions/simple-queue) extension
in Prusa Connect. These are in pull requests to the integration (print history
[#23](https://github.com/prusa3d/prusa-connect-homeassistant/pull/23), print queue
[#25](https://github.com/prusa3d/prusa-connect-homeassistant/pull/25), prompt
[#30](https://github.com/prusa3d/prusa-connect-homeassistant/pull/30), objects
[#31](https://github.com/prusa3d/prusa-connect-homeassistant/pull/31), flow factor
[#21](https://github.com/prusa3d/prusa-connect-homeassistant/pull/21)). Until they're released, the cards
leave those parts out.

## Install

[![Open your Home Assistant instance and open this repository in the Marketplace.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=rexit1982&repository=prusa-connect-ha-cards&category=plugin)

The button opens this repository in your Home Assistant's Marketplace (or HACS on older versions),
ready to install. Or add it yourself:

### With the Marketplace (Home Assistant 2026.11 and later)

1. Go to **Settings > Marketplace** and add this repository from its link,
   `https://github.com/rexit1982/prusa-connect-ha-cards`, as a **Dashboard**.
2. Install **Prusa Connect HA cards**. The Marketplace adds the dashboard resource itself.
3. Reload the browser.

### With HACS (Home Assistant 2026.10 and older)

1. In HACS, open the menu, choose **Custom repositories**, and add
   `https://github.com/rexit1982/prusa-connect-ha-cards` with the type **Dashboard**.
2. Download **Prusa Connect HA cards**, then reload the browser.

### By hand

1. Download `prusa-connect-ha-cards.js` from the
   [latest release](https://github.com/rexit1982/prusa-connect-ha-cards/releases/latest) into
   `/config/www/`.
2. Under **Settings > Dashboards > ⋮ > Resources**, add `/local/prusa-connect-ha-cards.js?v=0.13.1`
   as a **JavaScript module**. Change the `?v=` part whenever you update the file, so browsers fetch
   the new one.

## Use

### The printers card

```yaml
type: custom:pcl-printers-card
```

It looks best on a view of type **Panel**, which gives it the whole width.

| Option | Default | What it does |
| --- | --- | --- |
| `layout` | `pager` | `pager` shows one printer at a time, with a printer picker. `grid` shows all of them. |
| `show_camera` | `true` | Shows the printer's camera, when it has one. |
| `camera_view` | `auto` | `auto` for still images, `live` for the stream. |
| `history` | `5` | How many recent prints to list. `0` hides them. |
| `queue` | `true` | Shows the print queue and its controls. |
| `objects` | `true` | Shows the print's objects on the bed, to cancel one. |
| `temperature_unit` | `C` | `C` shows every temperature in °C. `native` keeps each sensor's own unit. |
| `show_offline` | `true` | Shows printers that are offline. |

### The queue card

```yaml
type: custom:pcl-queue-card
```

| Option | Default | What it does |
| --- | --- | --- |
| `title` | `Print queue` | The card's heading. Empty for none. |
| `show_empty` | `true` | Shows printers with nothing queued. |
| `show_offline` | `false` | Shows printers that are offline. |

### The queues view

Add this view in the dashboard's raw configuration editor. Options of the queue card can go under
`strategy:`.

```yaml
views:
  - strategy:
      type: custom:pcl-queue
    title: Queues
    path: queue
    icon: mdi:tray-full
    show_icon_and_title: true
```

Home Assistant builds this view each time you open it, so it can't be edited in the dashboard
editor. To change its layout, put the queue card on a view of your own instead.

## How the timeline is drawn

The timeline follows the simple-queue extension's own:

- The file on the bed lasts as long as the printer says is left.
- Each waiting file follows for its sliced print time, with 3 minutes between prints for taking the
  last one off the bed.
- A file with no print time is drawn as one hour, striped. The finish time then reads *at the
  earliest*.

## License

[MIT](LICENSE). Written with help from Claude, and checked by me.
