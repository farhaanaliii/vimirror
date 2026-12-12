#ifndef VIMIRROR_CORE_H
#define VIMIRROR_CORE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct ViMirrorCoreServer ViMirrorCoreServer;

uint32_t vimirror_core_abi_version(void);
/* log_path is the manager session log file the core appends server and panic lines to, or NULL for no file log. */
int32_t vimirror_core_start(const char *bind, uint16_t port, const char *web_dir, const char *log_path, ViMirrorCoreServer **out_server, char *error, size_t error_len);
char *vimirror_core_snapshot_json(ViMirrorCoreServer *server);
void vimirror_core_free_string(char *value);
void vimirror_core_stop(ViMirrorCoreServer *server);

#ifdef __cplusplus
}
#endif

#endif
