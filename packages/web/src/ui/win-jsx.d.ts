import type {
  WinAutoSuggestBox,
  WinAutoSuggestBoxItem,
} from "@winonweb/components/auto-suggest-box.js";
import type {
  WinBreadcrumbBar,
  WinBreadcrumbBarItem,
} from "@winonweb/components/breadcrumb-bar.js";
import type { ButtonAppearance, ButtonType, WinButton } from "@winonweb/components/button.js";
import type { WinComboBox, WinComboBoxItem } from "@winonweb/components/combo-box.js";
import type {
  AppBarLabelPosition,
  CommandBarClosedDisplayMode,
  CommandBarLabelPosition,
  CommandBarOverflowButtonVisibility,
  WinAppBarButton,
  WinAppBarSeparator,
  WinAppBarToggleButton,
  WinCommandBar,
} from "@winonweb/components/command-bar.js";
import type { ContentDialogButton, WinContentDialog } from "@winonweb/components/content-dialog.js";
import type {
  ExpandDirection,
  ExpanderContentAlignment,
  WinExpander,
} from "@winonweb/components/expander.js";
import type { FlyoutPlacement, WinFlyout } from "@winonweb/components/flyout.js";
import type { WinHyperlinkButton } from "@winonweb/components/hyperlink-button.js";
import type { InfoBadgeSeverity, WinInfoBadge } from "@winonweb/components/info-badge.js";
import type { InfoBarSeverity, WinInfoBar } from "@winonweb/components/info-bar.js";
import type {
  ListViewSelectionMode,
  WinListView,
  WinListViewGroup,
  WinListViewItem,
} from "@winonweb/components/list-view.js";
import type {
  MenuFlyoutItemType,
  WinMenuFlyout,
  WinMenuFlyoutItem,
  WinMenuFlyoutSeparator,
  WinMenuFlyoutSubItem,
} from "@winonweb/components/menu-flyout.js";
import type {
  NavigationViewBackButton,
  NavigationViewPaneDisplayMode,
  WinNavigationView,
  WinNavigationViewItem,
  WinNavigationViewItemHeader,
  WinNavigationViewItemSeparator,
} from "@winonweb/components/navigation-view.js";
import type { WinProgressBar } from "@winonweb/components/progress-bar.js";
import type { WinProgressRing } from "@winonweb/components/progress-ring.js";
import type {
  SegmentedAppearance,
  WinSegmented,
  WinSegmentedItem,
} from "@winonweb/components/segmented.js";
import type { WinSelectorBar, WinSelectorBarItem } from "@winonweb/components/selector-bar.js";
import type {
  SettingsContentAlignment,
  SettingsHorizontalContentAlignment,
  WinSettingsCard,
} from "@winonweb/components/settings-card.js";
import type { WinSettingsExpander } from "@winonweb/components/settings-expander.js";
import type {
  TabViewCloseButtonOverlayMode,
  TabViewWidthMode,
  WinTabView,
  WinTabViewItem,
} from "@winonweb/components/tab-view.js";
import type {
  TableViewDensity,
  TableViewGridLinesVisibility,
  TableViewHeadersVisibility,
  TableViewSelectionMode,
  TableViewSortCycle,
  TableViewSortDirection,
  WinTableView,
  WinTableViewColumn,
} from "@winonweb/components/table-view.js";
import type { TextBoxType, WinTextBox } from "@winonweb/components/text-box.js";
import type { WinToggleButton } from "@winonweb/components/toggle-button.js";
import type { WinToggleSwitch } from "@winonweb/components/toggle-switch.js";
import type { TooltipPlacement, WinTooltip } from "@winonweb/components/tooltip.js";
import type {
  TreeViewSelectionMode,
  WinTreeView,
  WinTreeViewItem,
} from "@winonweb/components/tree-view.js";

type WinBaseAttrs<T extends HTMLElement> = Omit<
  JSX.HTMLAttributes<T>,
  "slot" | "dir" | "aria-label"
> & {
  slot?: string;
  "aria-label"?: string;
  disabled?: boolean;
  name?: string;
};

declare module "@solidjs/web" {
  namespace JSX {
    interface ExplicitProperties {
      checked: boolean;
      selected: boolean;
      expanded: boolean;
      open: boolean;
      value: string | number | undefined;
      itemsSource: unknown[];
      selectedIndex: number;
      selectedItem: unknown;
      header: string | undefined;
      backEnabled: boolean;
      paneOpen: boolean;
      updateTextOnSelect: boolean;
      cellTemplate: ((item: unknown) => string | Node) | undefined;
      customSortComparer: ((a: unknown, b: unknown) => number) | undefined;
    }

    interface IntrinsicElements {
      "win-navigation-view": WinBaseAttrs<WinNavigationView> & {
        "pane-display-mode"?: NavigationViewPaneDisplayMode;
        "pane-closed"?: boolean;
        "no-pane"?: boolean;
        "no-pane-toggle"?: boolean;
        "pane-title"?: string;
        "no-settings"?: boolean;
        "back-button"?: NavigationViewBackButton;
        "back-enabled"?: boolean;
        header?: string;
        "no-always-show-header"?: boolean;
        "open-pane-length"?: number;
        "compact-pane-length"?: number;
        "compact-mode-threshold-width"?: number;
        "expanded-mode-threshold-width"?: number;
        "selection-follows-focus"?: boolean;
        label?: string;
        "back-label"?: string;
        "close-label"?: string;
        "open-pane-label"?: string;
        "close-pane-label"?: string;
        "settings-label"?: string;
        "more-label"?: string;
        "search-label"?: string;
      };
      "win-navigation-view-item": WinBaseAttrs<WinNavigationViewItem> & {
        icon?: string;
        selected?: boolean;
        expanded?: boolean;
        "no-select"?: boolean;
        "has-unrealized-children"?: boolean;
        value?: string;
      };
      "win-navigation-view-item-header": WinBaseAttrs<WinNavigationViewItemHeader>;
      "win-navigation-view-item-separator": WinBaseAttrs<WinNavigationViewItemSeparator>;

      "win-breadcrumb-bar": WinBaseAttrs<WinBreadcrumbBar> & {
        "more-label"?: string;
      };
      "win-breadcrumb-bar-item": WinBaseAttrs<WinBreadcrumbBarItem> & {
        value?: string;
        href?: string;
        target?: string;
        rel?: string;
        download?: string;
      };

      "win-button": WinBaseAttrs<WinButton> & {
        appearance?: ButtonAppearance;
        type?: ButtonType;
        value?: string;
      };
      "win-hyperlink-button": WinBaseAttrs<WinHyperlinkButton> & {
        href?: string;
        target?: string;
        rel?: string;
        download?: string;
      };
      "win-toggle-button": WinBaseAttrs<WinToggleButton> & {
        checked?: boolean;
        indeterminate?: boolean;
        "three-state"?: boolean;
        value?: string;
      };
      "win-toggle-switch": WinBaseAttrs<WinToggleSwitch> & {
        checked?: boolean;
        header?: string;
        "on-content"?: string;
        "off-content"?: string;
        value?: string;
      };

      "win-text-box": WinBaseAttrs<WinTextBox> & {
        value?: string;
        type?: TextBoxType;
        placeholder?: string;
        header?: string;
        description?: string;
        label?: string;
        readonly?: boolean;
        required?: boolean;
        minlength?: number;
        maxlength?: number;
        pattern?: string;
        autocomplete?: string;
        inputmode?: string;
      };
      "win-auto-suggest-box": WinBaseAttrs<WinAutoSuggestBox> & {
        value?: string;
        open?: boolean;
        "query-icon"?: string;
        "query-label"?: string;
        "text-member-path"?: string;
        placeholder?: string;
        header?: string;
        description?: string;
        label?: string;
        readonly?: boolean;
        required?: boolean;
        autocomplete?: string;
        inputmode?: string;
      };
      "win-auto-suggest-box-item": WinBaseAttrs<WinAutoSuggestBoxItem> & {
        value?: string;
      };
      "win-combo-box": WinBaseAttrs<WinComboBox> & {
        value?: string;
        "selected-index"?: number;
        open?: boolean;
        placeholder?: string;
        header?: string;
        description?: string;
        label?: string;
        required?: boolean;
        editable?: boolean;
      };
      "win-combo-box-item": WinBaseAttrs<WinComboBoxItem> & {
        value?: string;
        selected?: boolean;
      };

      "win-segmented": WinBaseAttrs<WinSegmented> & {
        appearance?: SegmentedAppearance;
        "selection-mode"?: "single" | "multiple";
        "selected-index"?: number;
      };
      "win-segmented-item": WinBaseAttrs<WinSegmentedItem> & {
        icon?: string;
        selected?: boolean;
        value?: string;
      };
      "win-selector-bar": WinBaseAttrs<WinSelectorBar> & {
        "selected-index"?: number;
      };
      "win-selector-bar-item": WinBaseAttrs<WinSelectorBarItem> & {
        icon?: string;
        selected?: boolean;
        value?: string;
      };

      "win-tab-view": WinBaseAttrs<WinTabView> & {
        "selected-index"?: number;
        "tab-width-mode"?: TabViewWidthMode;
        "close-button-overlay-mode"?: TabViewCloseButtonOverlayMode;
        "no-add-tab-button"?: boolean;
        "no-reorder"?: boolean;
        label?: string;
      };
      "win-tab-view-item": WinBaseAttrs<WinTabViewItem> & {
        header?: string;
        icon?: string;
        "icon-src"?: string;
        "header-slot"?: string;
        "icon-slot"?: string;
        "no-close"?: boolean;
        selected?: boolean;
        tooltip?: string;
      };

      "win-table-view": WinBaseAttrs<WinTableView> & {
        "selection-mode"?: TableViewSelectionMode;
        "headers-visibility"?: TableViewHeadersVisibility;
        "grid-lines-visibility"?: TableViewGridLinesVisibility;
        density?: TableViewDensity;
        "no-resize"?: boolean;
        "no-sort"?: boolean;
      };
      "win-table-view-column": WinBaseAttrs<WinTableViewColumn> & {
        header?: string;
        binding?: string;
        width?: string | number;
        "min-width"?: number;
        "max-width"?: number;
        "no-resize"?: boolean;
        "no-sort"?: boolean;
        "sort-direction"?: TableViewSortDirection;
        "sort-cycle"?: TableViewSortCycle;
        "sort-member-path"?: string;
      };

      "win-list-view": WinBaseAttrs<WinListView> & {
        "selection-mode"?: ListViewSelectionMode;
        "selected-index"?: number;
        "item-click-enabled"?: boolean;
        "no-check-boxes"?: boolean;
        "no-selection-follows-focus"?: boolean;
        "no-item-transitions"?: boolean;
      };
      "win-list-view-item": WinBaseAttrs<WinListViewItem> & {
        selected?: boolean;
        value?: string;
      };
      "win-list-view-group": WinBaseAttrs<WinListViewGroup> & {
        header?: string;
      };

      "win-tree-view": WinBaseAttrs<WinTreeView> & {
        "selection-mode"?: TreeViewSelectionMode;
      };
      "win-tree-view-item": WinBaseAttrs<WinTreeViewItem> & {
        expanded?: boolean;
        selected?: boolean;
        "has-unrealized-children"?: boolean;
        value?: string;
      };

      "win-expander": WinBaseAttrs<WinExpander> & {
        "expand-direction"?: ExpandDirection;
        "horizontal-content-alignment"?: ExpanderContentAlignment;
        header?: string;
        expanded?: boolean;
      };
      "win-settings-card": WinBaseAttrs<WinSettingsCard> & {
        header?: string;
        description?: string;
        icon?: string;
        "click-enabled"?: boolean;
        "content-alignment"?: SettingsContentAlignment;
        "horizontal-content-alignment"?: SettingsHorizontalContentAlignment;
        "action-icon"?: string;
        "no-action-icon"?: boolean;
        "action-icon-tooltip"?: string;
      };
      "win-settings-expander": WinBaseAttrs<WinSettingsExpander> & {
        header?: string;
        description?: string;
        icon?: string;
        "chevron-tooltip"?: string;
        expanded?: boolean;
      };

      "win-command-bar": WinBaseAttrs<WinCommandBar> & {
        open?: boolean;
        sticky?: boolean;
        "closed-display-mode"?: CommandBarClosedDisplayMode;
        "default-label-position"?: CommandBarLabelPosition;
        "overflow-button-visibility"?: CommandBarOverflowButtonVisibility;
        "no-dynamic-overflow"?: boolean;
        "more-label"?: string;
      };
      "win-app-bar-button": WinBaseAttrs<WinAppBarButton> & {
        label?: string;
        icon?: string;
        accelerator?: string;
        "label-position"?: AppBarLabelPosition;
        "dynamic-overflow-order"?: number;
      };
      "win-app-bar-toggle-button": WinBaseAttrs<WinAppBarToggleButton> & {
        checked?: boolean;
        value?: string;
        label?: string;
        icon?: string;
        accelerator?: string;
        "label-position"?: AppBarLabelPosition;
        "dynamic-overflow-order"?: number;
      };
      "win-app-bar-separator": WinBaseAttrs<WinAppBarSeparator> & {
        "dynamic-overflow-order"?: number;
      };

      "win-info-badge": WinBaseAttrs<WinInfoBadge> & {
        value?: number;
        icon?: string;
        severity?: InfoBadgeSeverity;
        "severity-icon"?: boolean;
      };
      "win-info-bar": WinBaseAttrs<WinInfoBar> & {
        open?: boolean;
        severity?: InfoBarSeverity;
        heading?: string;
        message?: string;
        "no-close"?: boolean;
        "no-icon"?: boolean;
        "close-label"?: string;
      };
      "win-progress-bar": WinBaseAttrs<WinProgressBar> & {
        value?: number;
        min?: number;
        max?: number;
        indeterminate?: boolean;
        paused?: boolean;
        error?: boolean;
        label?: string;
      };
      "win-progress-ring": WinBaseAttrs<WinProgressRing> & {
        value?: number;
        min?: number;
        max?: number;
        indeterminate?: boolean;
        inactive?: boolean;
        label?: string;
      };

      "win-tooltip": WinBaseAttrs<WinTooltip> & {
        for?: string;
        open?: boolean;
        placement?: TooltipPlacement;
      };
      "win-content-dialog": WinBaseAttrs<WinContentDialog> & {
        open?: boolean;
        heading?: string;
        "primary-button-text"?: string;
        "secondary-button-text"?: string;
        "close-button-text"?: string;
        "default-button"?: ContentDialogButton;
        "primary-button-disabled"?: boolean;
        "secondary-button-disabled"?: boolean;
        "full-size"?: boolean;
      };
      "win-flyout": WinBaseAttrs<WinFlyout> & {
        open?: boolean;
        anchor?: string;
        placement?: FlyoutPlacement;
        trigger?: "click" | "contextmenu";
        label?: string;
      };
      "win-menu-flyout": WinBaseAttrs<WinMenuFlyout> & {
        open?: boolean;
        anchor?: string;
        placement?: FlyoutPlacement;
        trigger?: "click" | "contextmenu";
        label?: string;
      };
      "win-menu-flyout-item": WinBaseAttrs<WinMenuFlyoutItem> & {
        type?: MenuFlyoutItemType;
        checked?: boolean;
        group?: string;
        accelerator?: string;
        value?: string;
        icon?: string;
      };
      "win-menu-flyout-sub-item": WinBaseAttrs<WinMenuFlyoutSubItem> & {
        text?: string;
        icon?: string;
      };
      "win-menu-flyout-separator": WinBaseAttrs<WinMenuFlyoutSeparator>;
    }
  }
}
