#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <seccomp.h>
#include <poppler.h>
#include <jpeglib.h>

#define MAX_BYTES (8 * 1024 * 1024)
#define SIDE 1568
#define RENDER_UID 65534

static void require(int ok) {
    if (!ok) _exit(1);
}

static void limit(int resource, rlim_t value) {
    require(setrlimit(resource, &(struct rlimit){value, value}) == 0);
}

static void isolate(int parent) {
    require(close_range(4, ~0U, 0) == 0);
    limit(RLIMIT_CORE, 0);
    limit(RLIMIT_FSIZE, 0);
    limit(RLIMIT_AS, 384 * 1024 * 1024);
    limit(RLIMIT_CPU, 4);
    limit(RLIMIT_NOFILE, 64);
    alarm(6);
    require(chroot("/opt/chickpea/page-root") == 0 && chdir("/") == 0);
    int cap = 0;
    while (prctl(PR_CAPBSET_READ, cap, 0, 0, 0) >= 0)
        require(prctl(PR_CAPBSET_DROP, cap++, 0, 0, 0) == 0);
    require(cap > 0 && errno == EINVAL);
    require(setgroups(0, NULL) == 0 && setresgid(RENDER_UID, RENDER_UID, RENDER_UID) == 0);
    require(setresuid(RENDER_UID, RENDER_UID, RENDER_UID) == 0);
    // Changing credentials clears the parent-death signal. Arm it afterwards.
    require(prctl(PR_SET_PDEATHSIG, SIGKILL) == 0 && getppid() == parent);
    require(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0);
    scmp_filter_ctx filter = seccomp_init(SCMP_ACT_ERRNO(EPERM));
    require(filter != NULL);
    const int allowed[] = {
        SCMP_SYS(read), SCMP_SYS(write), SCMP_SYS(close), SCMP_SYS(lseek), SCMP_SYS(pread64),
        SCMP_SYS(fstat), SCMP_SYS(newfstatat), SCMP_SYS(statx), SCMP_SYS(getdents64),
        SCMP_SYS(readlinkat), SCMP_SYS(faccessat), SCMP_SYS(faccessat2), SCMP_SYS(fcntl),
        SCMP_SYS(mmap), SCMP_SYS(munmap), SCMP_SYS(mprotect), SCMP_SYS(mremap), SCMP_SYS(madvise),
        SCMP_SYS(brk), SCMP_SYS(futex), SCMP_SYS(getrandom), SCMP_SYS(clock_gettime),
        SCMP_SYS(getpid), SCMP_SYS(gettid), SCMP_SYS(getuid), SCMP_SYS(geteuid),
        SCMP_SYS(rt_sigaction), SCMP_SYS(rt_sigprocmask), SCMP_SYS(rt_sigreturn),
        SCMP_SYS(exit), SCMP_SYS(exit_group),
#ifdef __x86_64__
        SCMP_SYS(access), SCMP_SYS(stat), SCMP_SYS(lstat), SCMP_SYS(readlink),
#endif
    };
    for (size_t i = 0; i < sizeof allowed / sizeof *allowed; ++i)
        require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, allowed[i], 0) == 0);
    require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, SCMP_SYS(openat), 1,
        SCMP_A2(SCMP_CMP_MASKED_EQ, O_ACCMODE | O_CREAT | O_TRUNC | (O_TMPFILE & ~O_DIRECTORY), 0)) == 0);
    require(seccomp_load(filter) == 0);
    require(write(3, "R", 1) == 1 && close(3) == 0);
}

static unsigned char *encode(cairo_surface_t *surface, int quality, unsigned long *size) {
    struct jpeg_error_mgr errors;
    struct jpeg_compress_struct out = {.err = jpeg_std_error(&errors)};
    jpeg_create_compress(&out);
    unsigned char *jpeg = NULL;
    jpeg_mem_dest(&out, &jpeg, size);
    out.image_width = cairo_image_surface_get_width(surface);
    out.image_height = cairo_image_surface_get_height(surface);
    out.in_color_space = JCS_EXT_BGRX;
    out.input_components = 4;
    jpeg_set_defaults(&out);
    jpeg_set_quality(&out, quality, TRUE);
    jpeg_start_compress(&out, TRUE);
    while (out.next_scanline < out.image_height) {
        JSAMPROW row = cairo_image_surface_get_data(surface) + out.next_scanline * cairo_image_surface_get_stride(surface);
        require(jpeg_write_scanlines(&out, &row, 1) == 1);
    }
    jpeg_finish_compress(&out);
    jpeg_destroy_compress(&out);
    return jpeg;
}

int main(int argc, char **argv) {
    require(argc == 4);
    int page = atoi(argv[1]), pages = atoi(argv[2]);
    require(page > 0 && page <= pages && pages <= 100);
    isolate(atoi(argv[3]));
    unsigned char *data = malloc(MAX_BYTES + 1);
    require(data != NULL);
    size_t length = fread(data, 1, MAX_BYTES + 1, stdin);
    require(feof(stdin) && !ferror(stdin) && length <= MAX_BYTES && length >= 5 && !memcmp(data, "%PDF-", 5));
    GBytes *bytes = g_bytes_new_take(data, length);
    PopplerDocument *doc = poppler_document_new_from_bytes(bytes, NULL, NULL);
    require(doc && poppler_document_get_n_pages(doc) == pages);
    PopplerPage *source = poppler_document_get_page(doc, page - 1);
    require(source != NULL);
    double w, h;
    poppler_page_get_size(source, &w, &h);
    require(isfinite(w) && isfinite(h) && w > 0 && h > 0);
    double scale = SIDE / fmax(w, h);
    require(isfinite(scale) && scale > 0);
    int width = (int)round(w * scale), height = (int)round(h * scale);
    require(width > 0 && height > 0 && width <= SIDE && height <= SIDE);
    cairo_surface_t *surface = cairo_image_surface_create(CAIRO_FORMAT_RGB24, width, height);
    cairo_t *canvas = cairo_create(surface);
    cairo_set_source_rgb(canvas, 1, 1, 1);
    cairo_paint(canvas);
    cairo_scale(canvas, scale, scale);
    poppler_page_render(source, canvas);
    cairo_surface_flush(surface);
    require(cairo_status(canvas) == CAIRO_STATUS_SUCCESS && cairo_surface_status(surface) == CAIRO_STATUS_SUCCESS);

    // Keep the original resolution on noisy scans. Claude converts above 512,000 bytes.
    unsigned long size = 0;
    unsigned char *jpeg = encode(surface, 82, &size);
    if (size > 512000) {
        free(jpeg);
        size = 0;
        jpeg = encode(surface, 60, &size);
    }
    require(size <= MAX_BYTES && fwrite(jpeg, 1, size, stdout) == size && fflush(stdout) == 0);
    _exit(0);
}
