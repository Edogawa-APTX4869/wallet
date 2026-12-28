package com.alqubaiti.wallet;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Interactive, resize-adaptive Android Home Screen Widget showing Currency Exchange rates.
 *
 * Supports in-place actions directly from the launcher (without opening the app):
 * - Tap any currency row to select it, update quick-reference tiers, and target + <Code> Expense
 * - Tap Flip (⇄) to invert directions across visible pairs
 * - Tap Page (1/3 ›) to cycle across all enabled/pinned currencies
 * - Tap Quick Reference bar to switch denomination tiers (e.g. 10/50/100 <-> 250/500/1,000)
 * - Tap Refresh (↻) to fetch fresh live market cross-rates in the background
 */
public class WalletExchangeWidgetProvider extends AppWidgetProvider {

    public static final String ACTION_SELECT_ROW = "com.alqubaiti.wallet.widget.EXCHANGE_SELECT_ROW";
    public static final String ACTION_TOGGLE_FLIP = "com.alqubaiti.wallet.widget.EXCHANGE_TOGGLE_FLIP";
    public static final String ACTION_CYCLE_TIER = "com.alqubaiti.wallet.widget.EXCHANGE_CYCLE_TIER";
    public static final String ACTION_NEXT_PAGE = "com.alqubaiti.wallet.widget.EXCHANGE_NEXT_PAGE";
    public static final String ACTION_REFRESH_MARKET = "com.alqubaiti.wallet.widget.EXCHANGE_REFRESH_MARKET";

    private static final ExecutorService REFRESH_EXECUTOR = Executors.newSingleThreadExecutor();

    private static final int[] ROW_IDS = {
            R.id.widget_rate_row_1,
            R.id.widget_rate_row_2,
            R.id.widget_rate_row_3,
            R.id.widget_rate_row_4,
            R.id.widget_rate_row_5
    };
    private static final int[] PAIR_IDS = {
            R.id.widget_rate_pair_1,
            R.id.widget_rate_pair_2,
            R.id.widget_rate_pair_3,
            R.id.widget_rate_pair_4,
            R.id.widget_rate_pair_5
    };
    private static final int[] VAL_IDS = {
            R.id.widget_rate_val_1,
            R.id.widget_rate_val_2,
            R.id.widget_rate_val_3,
            R.id.widget_rate_val_4,
            R.id.widget_rate_val_5
    };

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        updateAll(context, appWidgetManager, appWidgetIds);
    }

    @Override
    public void onAppWidgetOptionsChanged(
            Context context,
            AppWidgetManager appWidgetManager,
            int appWidgetId,
            Bundle newOptions
    ) {
        updateAll(context, appWidgetManager, new int[]{appWidgetId});
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent == null || intent.getAction() == null) return;
        String action = intent.getAction();
        AppWidgetManager mgr = AppWidgetManager.getInstance(context);
        if (mgr == null) return;

        int widgetId = intent.getIntExtra(
                AppWidgetManager.EXTRA_APPWIDGET_ID,
                AppWidgetManager.INVALID_APPWIDGET_ID
        );

        if (ACTION_SELECT_ROW.equals(action) && widgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            int rowIdx = Math.max(0, intent.getIntExtra("row_index", 0));
            WalletWidgetStore.setExchangeSelectedIdx(context, widgetId, rowIdx);
            updateAll(context, mgr, new int[]{widgetId});
        } else if (ACTION_TOGGLE_FLIP.equals(action) && widgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            boolean cur = WalletWidgetStore.isExchangeFlipped(context, widgetId);
            WalletWidgetStore.setExchangeFlipped(context, widgetId, !cur);
            updateAll(context, mgr, new int[]{widgetId});
        } else if (ACTION_CYCLE_TIER.equals(action) && widgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            int cur = WalletWidgetStore.getExchangeTier(context, widgetId);
            WalletWidgetStore.setExchangeTier(context, widgetId, cur == 0 ? 1 : 0);
            updateAll(context, mgr, new int[]{widgetId});
        } else if (ACTION_NEXT_PAGE.equals(action) && widgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            JSONObject snap = WalletWidgetStore.readSnapshot(context);
            JSONArray rates = snap.optJSONArray("rates");
            int total = rates != null ? rates.length() : 0;
            int pageSize = resolveMaxVisibleRows(mgr, widgetId);
            int totalPages = total == 0 ? 1 : (int) Math.ceil((double) total / pageSize);
            int nextPage = totalPages <= 1 ? 0 : (WalletWidgetStore.getExchangePage(context, widgetId) + 1) % totalPages;
            WalletWidgetStore.setExchangePage(context, widgetId, nextPage);
            WalletWidgetStore.setExchangeSelectedIdx(
                    context,
                    widgetId,
                    total == 0 ? 0 : Math.min(nextPage * pageSize, total - 1)
            );
            updateAll(context, mgr, new int[]{widgetId});
        } else if (ACTION_REFRESH_MARKET.equals(action)) {
            handleRefreshLiveRates(context.getApplicationContext(), mgr, widgetId);
        }
    }

    private void handleRefreshLiveRates(final Context appCtx, final AppWidgetManager mgr, final int targetWidgetId) {
        final PendingResult pendingResult = goAsync();
        final JSONObject snap = WalletWidgetStore.readSnapshot(appCtx);
        final String primaryCode = snap.optString("primaryCode", "BHD").trim().toUpperCase(Locale.ROOT);
        final String safeBase = primaryCode.isEmpty() ? "USD" : primaryCode;
        final String prevUpdated = snap.optString("updatedAtLabel", "Tap rows to select");

        // Immediate feedback on launcher
        WalletWidgetStore.updateUpdatedLabel(appCtx, "Refreshing live rates...");
        if (targetWidgetId != AppWidgetManager.INVALID_APPWIDGET_ID) {
            updateAll(appCtx, mgr, new int[]{targetWidgetId});
        } else {
            WalletWidgetStore.refreshAllWidgets(appCtx);
        }

        REFRESH_EXECUTOR.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL("https://open.er-api.com/v6/latest/" + Uri.encode(safeBase));
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                conn.setRequestProperty("Accept", "application/json");
                int status = conn.getResponseCode();
                if (status >= 200 && status < 300) {
                    StringBuilder sb = new StringBuilder();
                    try (BufferedReader br = new BufferedReader(
                            new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            sb.append(line);
                        }
                    }
                    JSONObject body = new JSONObject(sb.toString());
                    if ("success".equalsIgnoreCase(body.optString("result"))) {
                        JSONObject apiRates = body.optJSONObject("rates");
                        String hhmm = new SimpleDateFormat("HH:mm", Locale.US).format(new Date());
                        WalletWidgetStore.applyLiveMarketRates(appCtx, safeBase, apiRates, "Live " + hhmm);
                    } else {
                        WalletWidgetStore.updateUpdatedLabel(appCtx, prevUpdated);
                    }
                } else {
                    WalletWidgetStore.updateUpdatedLabel(appCtx, prevUpdated);
                }
            } catch (Exception ignored) {
                WalletWidgetStore.updateUpdatedLabel(appCtx, prevUpdated);
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
                WalletWidgetStore.refreshAllWidgets(appCtx);
                pendingResult.finish();
            }
        });
    }

    public static int resolveMaxVisibleRows(AppWidgetManager mgr, int widgetId) {
        if (mgr == null) return 3;
        try {
            Bundle opts = mgr.getAppWidgetOptions(widgetId);
            if (opts == null) return 3;
            int minHeight = opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 0);
            if (minHeight >= 290) return 5;
            if (minHeight >= 220) return 4;
            if (minHeight > 0 && minHeight < 130) return 2;
        } catch (Exception ignored) {
        }
        return 3;
    }

    public static void updateAll(Context context, AppWidgetManager manager, int[] widgetIds) {
        JSONObject snap = WalletWidgetStore.readSnapshot(context);
        String baseUpdated = snap.optString("updatedAtLabel", "Tap rows to select").trim();
        String primaryCode = snap.optString("primaryCode", "").trim().toUpperCase(Locale.ROOT);
        String defaultForeign = snap.optString("topForeignCode", "").trim().toUpperCase(Locale.ROOT);
        JSONArray rates = snap.optJSONArray("rates");
        int total = rates != null ? rates.length() : 0;

        for (int widgetId : widgetIds) {
            int reqBase = (Math.abs(widgetId) + 1) * 50;
            int pageSize = resolveMaxVisibleRows(manager, widgetId);
            int totalPages = total == 0 ? 1 : (int) Math.ceil((double) total / pageSize);
            int page = WalletWidgetStore.getExchangePage(context, widgetId);
            if (page >= totalPages) {
                page = 0;
                WalletWidgetStore.setExchangePage(context, widgetId, 0);
            }

            boolean flipped = WalletWidgetStore.isExchangeFlipped(context, widgetId);
            int tier = WalletWidgetStore.getExchangeTier(context, widgetId);
            int start = total <= pageSize
                    ? 0
                    : Math.min(page * pageSize, Math.max(0, total - pageSize));
            int countOnPage = Math.max(0, Math.min(pageSize, total - start));

            int selectedGlobal = WalletWidgetStore.getExchangeSelectedIdx(context, widgetId);
            if (selectedGlobal < start || selectedGlobal >= start + countOnPage) {
                selectedGlobal = countOnPage > 0 ? start : 0;
                WalletWidgetStore.setExchangeSelectedIdx(context, widgetId, selectedGlobal);
            }

            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_exchange);

            String subtitle = baseUpdated.isEmpty() ? "Tap rows to select" : baseUpdated;
            if (totalPages > 1) {
                subtitle = subtitle + "  \u00b7  " + (page + 1) + "/" + totalPages;
            }
            views.setTextViewText(R.id.widget_exchange_updated, subtitle);

            // Flip button state tint
            views.setInt(
                    R.id.widget_exchange_flip_btn,
                    "setBackgroundResource",
                    flipped ? R.drawable.widget_accent_soft_pill : R.drawable.widget_surface_pill
            );
            views.setTextColor(
                    R.id.widget_exchange_flip_btn,
                    context.getColor(flipped ? R.color.widget_accent : R.color.widget_text_primary)
            );

            String selectedFrom = primaryCode;
            String selectedTo = defaultForeign;
            String selectedForeign = defaultForeign;
            String quickRefText = "";

            for (int slot = 0; slot < ROW_IDS.length; slot++) {
                if (slot < countOnPage && rates != null) {
                    int itemIdx = start + slot;
                    JSONObject item = rates.optJSONObject(itemIdx);
                    if (item == null) {
                        views.setViewVisibility(ROW_IDS[slot], View.GONE);
                        continue;
                    }
                    String from = item.optString("from", "");
                    String to = item.optString("to", "");
                    String rateText = item.optString("rateText", "");
                    String inverseText = item.optString("inverseText", "");
                    String foreign = item.optString("foreignCode", "").trim().toUpperCase(Locale.ROOT);
                    if (foreign.isEmpty()) {
                        foreign = !from.equalsIgnoreCase(primaryCode) ? from : to;
                    }

                    if (from.isEmpty() || to.isEmpty() || rateText.isEmpty()) {
                        views.setViewVisibility(ROW_IDS[slot], View.GONE);
                        continue;
                    }

                    String shownFrom = flipped ? to : from;
                    String shownTo = flipped ? from : to;
                    String shownVal = (flipped && !inverseText.isEmpty()) ? inverseText : rateText;
                    boolean isSelected = (itemIdx == selectedGlobal);

                    views.setViewVisibility(ROW_IDS[slot], View.VISIBLE);
                    views.setTextViewText(PAIR_IDS[slot], shownFrom + " \u2192 " + shownTo);
                    views.setTextViewText(VAL_IDS[slot], shownVal);
                    views.setInt(
                            ROW_IDS[slot],
                            "setBackgroundResource",
                            isSelected ? R.drawable.widget_row_selected_pill : R.drawable.widget_surface_pill
                    );

                    views.setOnClickPendingIntent(
                            ROW_IDS[slot],
                            WalletWidgetStore.buildBroadcastIntent(
                                    context,
                                    WalletExchangeWidgetProvider.class,
                                    ACTION_SELECT_ROW,
                                    widgetId,
                                    reqBase + 10 + slot,
                                    itemIdx,
                                    true
                            )
                    );

                    if (isSelected) {
                        selectedFrom = shownFrom;
                        selectedTo = shownTo;
                        selectedForeign = foreign;
                        String chosenQuick;
                        if (flipped) {
                            chosenQuick = (tier == 1)
                                    ? item.optString("invQuickRefAltText", "")
                                    : item.optString("invQuickRefText", "");
                            if (chosenQuick.isEmpty()) {
                                chosenQuick = item.optString("invQuickRefText", "");
                            }
                        } else {
                            chosenQuick = (tier == 1)
                                    ? item.optString("quickRefAltText", "")
                                    : item.optString("quickRefText", "");
                            if (chosenQuick.isEmpty()) {
                                chosenQuick = item.optString("quickRefText", "");
                            }
                        }
                        if (!chosenQuick.isEmpty()) {
                            quickRefText = chosenQuick;
                        } else if (!flipped) {
                            String q10 = item.optString("quick10", "");
                            String q50 = item.optString("quick50", "");
                            String q100 = item.optString("quick100", "");
                            if (!q10.isEmpty() && !q100.isEmpty()) {
                                quickRefText = "10 " + shownFrom + " = " + q10
                                        + (q50.isEmpty() ? "" : "  \u00b7  50 = " + q50)
                                        + "  \u00b7  100 = " + q100;
                            }
                        }
                    }
                } else {
                    views.setViewVisibility(ROW_IDS[slot], View.GONE);
                }
            }

            views.setViewVisibility(R.id.widget_exchange_empty, countOnPage == 0 ? View.VISIBLE : View.GONE);

            if (!quickRefText.isEmpty()) {
                views.setViewVisibility(R.id.widget_exchange_quick_ref, View.VISIBLE);
                views.setTextViewText(R.id.widget_exchange_quick_ref, quickRefText + "  \u25b8");
                views.setOnClickPendingIntent(
                        R.id.widget_exchange_quick_ref,
                        WalletWidgetStore.buildBroadcastIntent(
                                context,
                                WalletExchangeWidgetProvider.class,
                                ACTION_CYCLE_TIER,
                                widgetId,
                                reqBase + 3,
                                0,
                                false
                        )
                );
            } else {
                views.setViewVisibility(R.id.widget_exchange_quick_ref, View.GONE);
            }

            if (totalPages > 1) {
                views.setViewVisibility(R.id.widget_exchange_page_btn, View.VISIBLE);
                views.setTextViewText(R.id.widget_exchange_page_btn, (page + 1) + "/" + totalPages + " \u203a");
                views.setOnClickPendingIntent(
                        R.id.widget_exchange_page_btn,
                        WalletWidgetStore.buildBroadcastIntent(
                                context,
                                WalletExchangeWidgetProvider.class,
                                ACTION_NEXT_PAGE,
                                widgetId,
                                reqBase + 4,
                                0,
                                false
                        )
                );
            } else {
                views.setViewVisibility(R.id.widget_exchange_page_btn, View.GONE);
            }

            String convertUri = (!selectedFrom.isEmpty() && !selectedTo.isEmpty() && !selectedFrom.equals(selectedTo))
                    ? "com.alqubaiti.wallet://app/exchange?from=" + Uri.encode(selectedFrom) + "&to=" + Uri.encode(selectedTo)
                    : "com.alqubaiti.wallet://app/exchange";

            String expenseUri = selectedForeign.isEmpty()
                    ? "com.alqubaiti.wallet://app/new?type=withdrawal"
                    : "com.alqubaiti.wallet://app/new?type=withdrawal&foreignCode=" + Uri.encode(selectedForeign);

            views.setTextViewText(
                    R.id.widget_exchange_btn_expense,
                    selectedForeign.isEmpty() ? "+ Expense" : "+ " + selectedForeign + " Expense"
            );

            // Header broadcast controls
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_flip_btn,
                    WalletWidgetStore.buildBroadcastIntent(
                            context,
                            WalletExchangeWidgetProvider.class,
                            ACTION_TOGGLE_FLIP,
                            widgetId,
                            reqBase + 1,
                            0,
                            false
                    )
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_refresh_btn,
                    WalletWidgetStore.buildBroadcastIntent(
                            context,
                            WalletExchangeWidgetProvider.class,
                            ACTION_REFRESH_MARKET,
                            widgetId,
                            reqBase + 2,
                            0,
                            false
                    )
            );

            // Deep links
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_root,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 20, convertUri)
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_header_info,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 21, convertUri)
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_open_btn,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 22, convertUri)
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_btn_expense,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 23, expenseUri)
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_btn_transfer,
                    WalletWidgetStore.buildDeepLinkIntent(context, reqBase + 24, "com.alqubaiti.wallet://app/new?type=transfer")
            );

            manager.updateAppWidget(widgetId, views);
        }
    }
}
