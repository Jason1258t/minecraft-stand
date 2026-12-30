import java.awt.Rectangle;
import java.awt.Robot;
import java.awt.Toolkit;
import java.awt.event.InputEvent;
import java.awt.event.KeyEvent;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import javax.imageio.ImageIO;

// Одна операция на закрытом Xvfb. До разрешения родителя ввод и снимки запрещены.
class GameInput {
    private static int key(String name) {
        return switch (name) {
            case "W" -> KeyEvent.VK_W;
            case "A" -> KeyEvent.VK_A;
            case "S" -> KeyEvent.VK_S;
            case "D" -> KeyEvent.VK_D;
            case "F9" -> KeyEvent.VK_F9;
            case "E" -> KeyEvent.VK_E;
            case "SHIFT" -> KeyEvent.VK_SHIFT;
            case "SPACE" -> KeyEvent.VK_SPACE;
            case "ESCAPE" -> KeyEvent.VK_ESCAPE;
            default -> {
                if (!name.matches("[1-9]")) throw new IllegalArgumentException();
                yield KeyEvent.VK_0 + Integer.parseInt(name);
            }
        };
    }

    public static void main(String[] args) throws Exception {
        if (!System.getenv("DISPLAY").matches(":[0-9]+") || System.getenv("XAUTHORITY") == null)
            throw new IllegalStateException("Нет отдельного дисплея");
        var robot = new Robot();
        var screen = new Rectangle(Toolkit.getDefaultToolkit().getScreenSize());
        System.out.write(1);
        System.out.flush();
        var reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.US_ASCII));
        var request = reader.readLine();
        if (request == null) return;
        var fields = request.split(" ");
        switch (fields[0]) {
            case "release" -> {
                for (String name : "W A S D E SHIFT SPACE ESCAPE F9 1 2 3 4 5 6 7 8 9".split(" "))
                    robot.keyRelease(key(name));
                robot.mouseRelease(InputEvent.BUTTON1_DOWN_MASK | InputEvent.BUTTON3_DOWN_MASK);
            }
            case "frame" -> {
                var out = new ByteArrayOutputStream();
                if (!ImageIO.write(robot.createScreenCapture(screen), "png", out) || out.size() > 2097152)
                    throw new IllegalStateException("Слишком большой кадр");
                out.writeTo(System.out);
            }
            case "tap" -> {
                int code = key(fields[1]), ms = Integer.parseInt(fields[2]);
                if (ms < 1 || ms > 500) throw new IllegalArgumentException();
                try {
                    robot.keyPress(code);
                    robot.delay(ms);
                } finally {
                    robot.keyRelease(code);
                }
            }
            case "mouse" -> {
                int x = Integer.parseInt(fields[2]), y = Integer.parseInt(fields[3]);
                if (!screen.contains(x, y)) throw new IllegalArgumentException();
                int button = switch (fields[1]) {
                    case "left" -> InputEvent.BUTTON1_DOWN_MASK;
                    case "right" -> InputEvent.BUTTON3_DOWN_MASK;
                    case "move" -> 0;
                    default -> throw new IllegalArgumentException();
                };
                robot.mouseMove(x, y);
                if (button != 0) {
                    try {
                        robot.mousePress(button);
                    } finally {
                        robot.mouseRelease(button);
                    }
                }
            }
            default -> throw new IllegalArgumentException();
        }
        System.out.flush();
    }
}
