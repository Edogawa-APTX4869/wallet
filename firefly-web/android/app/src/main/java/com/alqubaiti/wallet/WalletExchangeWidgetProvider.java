package com.alqubaiti.wallet;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.net.Uri;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Android Home Screen Widget (4x2) showing pinned/stored Currency Exchange rates,
 * quick 10/50/100 conversion reference, and 1-tap Converter / Foreign Expense actions.
 */
public class WalletExchangeWidgetProvider extends AppWidgetProvider {

    private static final int[] ROW_IDS = {
            R.id.widget_rate_row_1,
            R.id.widget_rate_row_2,
            R.id.widget_rate_row_3
    };
    private static final int[] PAIR_IDS = {
            R.id.widget_rate_pair_1,
            R.id.widget_rate_pair_2,
            R.id.widget_rate_pair_3
    };
    private static final int[] VAL_IDS = {
            R.id.widget_rate_val_1,
            R.id.widget_rate_val_2,
            R.id.widget_rate_val_3
    };

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        updateAll(context, appWidgetManager, appWidgetIds);
    }

    public static void updateAll(Context context, AppWidgetManager manager, int[] widgetIds) {
        JSONObject snap = WalletWidgetStore.readSnapshot(context);
        String updatedLabel = snap.optString("updatedAtLabel", "Tap to convert");
        String topForeign = snap.optString("topForeignCode", "").trim();
        JSONArray rates = snap.optJSONArray("rates");

        for (int widgetId : widgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_exchange);
            views.setTextViewText(
                    R.id.widget_exchange_updated,
                    updatedLabel.isEmpty() ? "Tap to convert" : updatedLabel
            );

            int shown = 0;
            String quickRefText = "";
            if (rates != null) {
                for (int i = 0; i < Math.min(3, rates.length()); i++) {
                    JSONObject item = rates.optJSONObject(i);
                    if (item == null) continue;
                    String from = item.optString("from", "");
                    String to = item.optString("to", "");
                    String rateText = item.optString("rateText", "");
                    if (from.isEmpty() || to.isEmpty() || rateText.isEmpty()) continue;

                    views.setViewVisibility(ROW_IDS[shown], View.VISIBLE);
                    views.setTextViewText(PAIR_IDS[shown], from + " \u2192 " + to);
                    views.setTextViewText(VAL_IDS[shown], rateText);

                    String pairUri = "com.alqubaiti.wallet://app/exchange?from="
                            + Uri.encode(from) + "&to=" + Uri.encode(to);
                    views.setOnClickPendingIntent(
                            ROW_IDS[shown],
                            WalletWidgetStore.buildDeepLinkIntent(context, 4100 + shown, pairUri)
                    );

                    if (shown == 0) {
                        String smartQuick = item.optString("quickRefText", "").trim();
                        if (!smartQuick.isEmpty()) {
                            quickRefText = smartQuick;
                        } else {
                            String q10 = item.optString("quick10", "");
                            String q50 = item.optString("quick50", "");
                            String q100 = item.optString("quick100", "");
                            if (!q10.isEmpty() && !q100.isEmpty()) {
                                quickRefText = "10 " + from + " = " + q10
                                        + (q50.isEmpty() ? "" : "  \u00b7  50 = " + q50)
                                        + "  \u00b7  100 = " + q100;
                            }
                        }
                    }
                    shown++;
                }
            }

            for (int i = shown; i < 3; i++) {
                views.setViewVisibility(ROW_IDS[i], View.GONE);
            }

            views.setViewVisibility(R.id.widget_exchange_empty, shown == 0 ? View.VISIBLE : View.GONE);
            if (!quickRefText.isEmpty()) {
                views.setViewVisibility(R.id.widget_exchange_quick_ref, View.VISIBLE);
                views.setTextViewText(R.id.widget_exchange_quick_ref, quickRefText);
            } else {
                views.setViewVisibility(R.id.widget_exchange_quick_ref, View.GONE);
            }

            String expenseUri = topForeign.isEmpty()
                    ? "com.alqubaiti.wallet://app/new?type=withdrawal"
                    : "com.alqubaiti.wallet://app/new?type=withdrawal&foreignCode=" + Uri.encode(topForeign);
            views.setTextViewText(
                    R.id.widget_exchange_btn_expense,
                    topForeign.isEmpty() ? "+ Expense" : "+ " + topForeign + " Expense"
            );

            views.setOnClickPendingIntent(
                    R.id.widget_exchange_root,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4110, "com.alqubaiti.wallet://app/exchange")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_open_btn,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4111, "com.alqubaiti.wallet://app/exchange")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_btn_expense,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4112, expenseUri)
            );
            views.setOnClickPendingIntent(
                    R.id.widget_exchange_btn_transfer,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4113, "com.alqubaiti.wallet://app/new?type=transfer")
            );

            manager.updateAppWidget(widgetId, views);
        }
    }
}
