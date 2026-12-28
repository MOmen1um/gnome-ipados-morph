// prefs.js — Libadwaita preferences UI for tuning physics, acceleration, and leaf geometry.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function addSpinRow(group, settings, { key, title, subtitle, min, max, step, digits = 2 }) {
    const adjustment = new Gtk.Adjustment({
        lower: min,
        upper: max,
        step_increment: step,
        page_increment: step * 5,
    });

    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment,
        digits,
    });

    settings.bind(
        key,
        row,
        'value',
        Gio.SettingsBindFlags.DEFAULT
    );

    group.add(row);
    return row;
}

export default class IpadosMorphPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(560, 680);

        const page = new Adw.PreferencesPage({
            title: 'Физика и анимации',
            icon_name: 'preferences-desktop-effects-symbolic',
        });

        // Group 1: Speed & Acceleration Curve
        const speedGroup = new Adw.PreferencesGroup({
            title: 'Скорость и кривая разгона',
            description: 'Настройка ускорения при открытии и зеркального замедления при закрытии',
        });

        addSpinRow(speedGroup, settings, {
            key: 'speed-multiplier',
            title: 'Множитель скорости',
            subtitle: 'Общий темп анимации (по умолчанию 2.25)',
            min: 0.5,
            max: 5.0,
            step: 0.1,
            digits: 2,
        });

        addSpinRow(speedGroup, settings, {
            key: 'accel-curve',
            title: 'Кривая разгона / торможения',
            subtitle: 'Ускорение при вылете и зеркальное замедление при посадке (0 = ровно, 0.5 = выраженно)',
            min: 0.0,
            max: 0.9,
            step: 0.05,
            digits: 2,
        });

        addSpinRow(speedGroup, settings, {
            key: 'spring-stiffness',
            title: 'Жёсткость пружины',
            subtitle: 'Базовая упругость движения',
            min: 80,
            max: 900,
            step: 10,
            digits: 0,
        });

        addSpinRow(speedGroup, settings, {
            key: 'spring-damping',
            title: 'Демпфирование (вязкость)',
            subtitle: 'Плавность торможения в конце пути',
            min: 8,
            max: 80,
            step: 1,
            digits: 0,
        });

        // Group 2: Leaf Geometry & Dock Icon
        const shapeGroup = new Adw.PreferencesGroup({
            title: 'Геометрия листка и иконки',
            description: 'Форма вытягивания сверху вниз, наклон и отклик иконки дока',
        });

        addSpinRow(shapeGroup, settings, {
            key: 'corner-lag-ms',
            title: 'Задержка нижней грани (мс)',
            subtitle: 'Насколько сильно верхняя грань опережает нижнюю при прилипании',
            min: 0,
            max: 180,
            step: 5,
            digits: 0,
        });

        addSpinRow(shapeGroup, settings, {
            key: 'taper-amount',
            title: 'Сужение нижней части (талия)',
            subtitle: 'Насколько узким становится низ листка в полёте (0..0.85)',
            min: 0.0,
            max: 0.85,
            step: 0.03,
            digits: 2,
        });

        addSpinRow(shapeGroup, settings, {
            key: 'lean-angle',
            title: 'Наклон к иконке (градусы)',
            subtitle: 'Боковой наклон в зависимости от позиции иконки в доке',
            min: 0.0,
            max: 25.0,
            step: 1.0,
            digits: 1,
        });

        addSpinRow(shapeGroup, settings, {
            key: 'icon-wobble',
            title: 'Воблинг иконки при посадке',
            subtitle: 'Амплитуда инерционного покачивания иконки в доке',
            min: 0.0,
            max: 35.0,
            step: 1.0,
            digits: 1,
        });

        addSpinRow(shapeGroup, settings, {
            key: 'handoff-ratio',
            title: 'Момент передачи живому окну',
            subtitle: 'Доля пути (0.20..0.98), на которой карточка сменяется окном',
            min: 0.2,
            max: 0.98,
            step: 0.02,
            digits: 2,
        });

        const closeRow = new Adw.SwitchRow({
            title: 'Анимировать сворачивание и закрытие',
            subtitle: 'Плавный возврат окна обратно в иконку дока',
        });
        settings.bind('animate-close', closeRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        shapeGroup.add(closeRow);

        page.add(speedGroup);
        page.add(shapeGroup);
        window.add(page);
    }
}
