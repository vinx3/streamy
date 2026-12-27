#pragma once

#include <stdbool.h>
#include <stdint.h>

#include "esp_err.h"
#include "esp_lcd_panel_ops.h"

esp_err_t sy_frame_sync_init(esp_lcd_panel_handle_t panel);
void sy_frame_sync_drain(void);
bool sy_frame_sync_wait(uint32_t timeout_ms);
