/* Guition ESP32-S3 4848S040 pin map (measured / verified on the board). */
#pragma once

#define SY_PIN_BL 38
#define SY_PIN_LCD_CS 39
#define SY_PIN_LCD_SCL 48
#define SY_PIN_LCD_SDA 47
#define SY_PIN_HSYNC 16
#define SY_PIN_VSYNC 17
#define SY_PIN_DE 18
#define SY_PIN_PCLK 21
#define SY_PIN_TOUCH_SDA 19
#define SY_PIN_TOUCH_SCL 45

#define SY_LCD_W 480
#define SY_LCD_H 480
#define SY_BOUNCE_PX (SY_LCD_W * 20)
