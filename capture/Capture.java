import java.awt.Rectangle;
import java.awt.Robot;
import java.awt.Toolkit;
import java.io.File;
import java.util.HashSet;
import javax.imageio.ImageIO;

/** Снимок всего экрана DISPLAY в PNG и число различных цветов (до 4096): java Capture.java <файл.png> */
class Capture {
    public static void main(String[] args) throws Exception {
        var screen = new Rectangle(Toolkit.getDefaultToolkit().getScreenSize());
        var image = new Robot().createScreenCapture(screen);
        if (!ImageIO.write(image, "png", new File(args[0]))) throw new IllegalStateException("PNG writer");
        var colors = new HashSet<Integer>();
        for (int y = 0; y < image.getHeight() && colors.size() < 4096; y += 4)
            for (int x = 0; x < image.getWidth() && colors.size() < 4096; x += 4) colors.add(image.getRGB(x, y));
        System.out.println("colors=" + colors.size());
    }
}
