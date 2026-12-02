package tfc.stand.probe;

/** Наблюдатель кадра в bootstrap loader: доступен из изолированного модуля Minecraft. */
public final class MenuProbe {
    private static long lastFrame;
    private static boolean worldRendered;
    public static void beginFrame() { worldRendered = false; }
    public static void renderedWorld() { worldRendered = true; }
    public static void mark(Object minecraft) {
        boolean rendered = worldRendered;
        worldRendered = false;
        long time = System.currentTimeMillis();
        if (time - lastFrame < 1000) return;
        lastFrame = time;
        Object screen;
        boolean overlay;
        boolean world;
        try {
            overlay = minecraft.getClass().getMethod("getOverlay").invoke(minecraft) != null;
            screen = minecraft.getClass().getField("screen").get(minecraft);
            world = rendered && screen == null && !overlay
                    && minecraft.getClass().getField("level").get(minecraft) != null
                    && minecraft.getClass().getField("player").get(minecraft) != null;
        } catch (Throwable error) { System.err.println("TFC MENU PROBE FAIL: " + error); Runtime.getRuntime().halt(86); return; }
        boolean title = false;
        if (screen != null) for (Class<?> type = screen.getClass(); type != null; type = type.getSuperclass())
            if (type.getName().equals("net.minecraft.client.gui.screens.TitleScreen")) title = true;
        System.out.println("TFC MENU " + (title && !overlay ? "FRAME " : "BLOCKED ") + time);
        System.out.println("TFC WORLD " + (world ? "FRAME " : "BLOCKED ") + time);
    }

}
