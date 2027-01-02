import type { UiAssets } from './assets';
import { buttonText, slices } from './native-feedback';
import { DEFAULT_PREFERENCES, HOTKEY_PROFILES, UI_PALETTES, normalizePreferences, type Preferences } from './preferences';

export interface OptionsModel {
  preferences: Preferences;
  speeds: string[];
  profiles: readonly string[];
  palettes: readonly string[];
  showFps?: boolean;
}

/** Supported options in an owned WPFG-derived panel. Unimplemented engine
 * controls are omitted rather than offered as inert checkboxes.
 */
export class OptionsDialog {
  readonly element: HTMLDialogElement;
  private form: HTMLFormElement;
  private model?: OptionsModel;
  private fpsCheckbox: HTMLInputElement;

  constructor(parent: HTMLElement, ui: UiAssets | undefined, strings: Record<string, string>,
    private apply: (preferences: Preferences) => void, private sound: () => void,
    private onShowFps?: (show: boolean) => void) {
    const text = (key: string, fallback: string) => strings[key] ?? fallback;
    const dialog = document.createElement('dialog');
    this.element = dialog; dialog.id = 'options-dialog'; dialog.setAttribute('aria-labelledby', 'options-title');
    const form = document.createElement('form'); this.form = form; form.method = 'dialog';
    const heading = document.createElement('h2'); heading.id = 'options-title'; heading.textContent = text('options', 'Options');
    form.append(heading);
    const field = (name: keyof Preferences, labelText: string, help?: string) => {
      const label = document.createElement('label'); label.htmlFor = `option-${name}`; label.textContent = labelText;
      if (help) label.title = help;
      form.append(label);
    };
    const select = (name: keyof Preferences) => {
      const element = document.createElement('select'); element.name = name; element.id = `option-${name}`;
      form.append(element); return element;
    };
    field('speed', text('gameSpeed', 'Game Speed'), strings.gameSpeedHelp); select('speed');
    field('hotkeys', text('hotkeyProfile', 'Hotkey Profile'));
    const hotkeys = select('hotkeys');
    const hotkeyNames = [text('hotkeysDefinitive', 'Definitive Hotkeys'), text('hotkeysClassic', 'Classic Hotkeys'),
      text('hotkeysHd', 'HD Hotkeys'), text('hotkeysLeft', 'Left-handed Hotkeys')];
    HOTKEY_PROFILES.forEach((id, index) => hotkeys.add(new Option(hotkeyNames[index], id)));
    field('palette', `${text('optionsInterface', 'Interface')}: ${text('colorBlindMode', 'Color Blind Mode')}`);
    const palette = select('palette');
    const paletteNames = [text('paletteDefault', 'Off'), text('paletteDeuteranopia', 'Deuteranopia'),
      text('paletteProtanopia', 'Protanopia'), text('paletteTritanopia', 'Tritanopia')];
    UI_PALETTES.forEach((id, index) => palette.add(new Option(paletteNames[index], id)));
    for (const name of ['music', 'sound'] as const) {
      field(name, text(`${name}Volume`, name === 'music' ? 'Music Volume' : 'Sound Volume'), strings[`${name}VolumeHelp`]);
      const row = document.createElement('div'); row.className = 'option-volume';
      const input = document.createElement('input'); input.name = name; input.id = `option-${name}`;
      input.type = 'range'; input.min = '0'; input.max = '100'; input.step = '1';
      const output = document.createElement('output'); output.setAttribute('for', input.id);
      input.addEventListener('input', () => { output.value = input.value; });
      row.append(input, output); form.append(row);
    }
    const fpsLabel = document.createElement('label');
    fpsLabel.htmlFor = 'option-showFps';
    fpsLabel.textContent = text('showFpsOverlay', 'FPS & Telemetry Overlay (F11)');
    fpsLabel.title = 'Toggle live framerate and frame-budget overlay (F11 or Shift+F11)';
    form.append(fpsLabel);
    const fpsCheckbox = document.createElement('input');
    fpsCheckbox.type = 'checkbox';
    fpsCheckbox.name = 'showFps';
    fpsCheckbox.id = 'option-showFps';
    fpsCheckbox.className = 'option-toggle';
    this.fpsCheckbox = fpsCheckbox;
    form.append(fpsCheckbox);
    const actions = document.createElement('div'); actions.className = 'options-actions';
    for (const [action, label] of [['apply', text('apply', 'Apply')], ['ok', text('optionsOk', 'OK')], ['cancel', text('optionsCancel', 'Cancel')]]) {
      const button = document.createElement('button'); button.type = 'button'; button.dataset.optionAction = action;
      button.textContent = label;
      if (ui?.nativeFeedback) { button.classList.add('native-button'); buttonText(button, label); }
      button.addEventListener('click', () => {
        this.sound();
        if (action !== 'cancel') {
          this.apply(this.read());
          this.onShowFps?.(this.fpsCheckbox.checked);
        }
        if (action !== 'apply') this.close();
      });
      actions.append(button);
    }
    form.append(actions); dialog.append(form); parent.append(dialog);
    form.addEventListener('submit', event => {
      event.preventDefault();
      this.apply(this.read());
      this.onShowFps?.(this.fpsCheckbox.checked);
      this.close();
    });
    // Only swallow game keys while the dialog is actually open: a closed
    // <dialog> is still an ancestor in the DOM, so an unconditional
    // stopPropagation here keeps eating keys if focus is left inside it (#349).
    dialog.addEventListener('keydown', event => { if (dialog.open) event.stopPropagation(); });
    dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    const native = ui?.nativeFeedback;
    if (native?.options) {
      dialog.classList.add('native-options');
      dialog.style.setProperty('--options-width', String(native.options.panelWidth));
      dialog.style.setProperty('--options-height', String(native.options.panelHeight));
      dialog.style.setProperty('--options-font', String(native.options.fontSize));
      dialog.style.setProperty('--options-heading', String(native.options.headingSize));
      if (native.options.frame) {
        const frame = document.createElement('div'); slices(frame, native.options.frame, ui!); dialog.prepend(frame);
      }
    }
  }

  show(model: OptionsModel): void {
    this.model = model;
    const speed = this.form.elements.namedItem('speed') as HTMLSelectElement;
    speed.replaceChildren(...model.speeds.map((label, index) => new Option(label, String(index))));
    const hotkeys = this.form.elements.namedItem('hotkeys') as HTMLSelectElement;
    for (const option of hotkeys.options) option.disabled = !model.profiles.includes(option.value);
    const palette = this.form.elements.namedItem('palette') as HTMLSelectElement;
    for (const option of palette.options) option.disabled = !model.palettes.includes(option.value);
    for (const [key, value] of Object.entries(model.preferences)) {
      const input = this.form.elements.namedItem(key) as HTMLInputElement | HTMLSelectElement;
      input.value = String(value);
      if (key === 'music' || key === 'sound') input.dispatchEvent(new Event('input'));
    }
    this.fpsCheckbox.checked = Boolean(model.showFps);
    if (!this.element.open) this.element.showModal();
  }

  close(): void {
    this.element.close();
    // Chrome can leave document.activeElement on a button inside the now
    // closed dialog, and the closed subtree cannot hold focus but the browser
    // does not re-sync it; every later game key would land on the dead
    // button. Release it synchronously here, as the confirmation dialog's
    // click handlers do (#349).
    if (this.element.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  }

  private read(): Preferences {
    if (!this.model) return { ...DEFAULT_PREFERENCES };
    const data = new FormData(this.form);
    return normalizePreferences({ speed: Number(data.get('speed')), hotkeys: data.get('hotkeys'), palette: data.get('palette'),
      music: Number(data.get('music')), sound: Number(data.get('sound')) });
  }
}
