package com.alqubaiti.wallet;

import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.widget.RemoteViews;

/**
 * Compact 4x1 Android Home Screen Quick Actions Bar for 1-tap Expense, Income, Transfer & Exchange.
 */
public class WalletQuickActionsWidgetProvider extends AppWidgetProvider {

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        updateAll(context, appWidgetManager, appWidgetIds);
    }

    public static void updateAll(Context context, AppWidgetManager manager, int[] widgetIds) {
        for (int widgetId : widgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_quick_actions);
            views.setOnClickPendingIntent(
                    R.id.widget_quick_expense,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4301, "com.alqubaiti.wallet://app/new?type=withdrawal")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_quick_income,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4302, "com.alqubaiti.wallet://app/new?type=deposit")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_quick_transfer,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4303, "com.alqubaiti.wallet://app/new?type=transfer")
            );
            views.setOnClickPendingIntent(
                    R.id.widget_quick_exchange,
                    WalletWidgetStore.buildDeepLinkIntent(context, 4304, "com.alqubaiti.wallet://app/exchange")
            );
            manager.updateAppWidget(widgetId, views);
        }
    }
}
