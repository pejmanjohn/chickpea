// This source is Apache-2.0. A distributed helper binary links Poppler (GPL) and is licensed GPL-3.0-only.
#define _GNU_SOURCE
#include <endian.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <stdint.h>
#include <linux/capability.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <seccomp.h>
#include <poppler.h>
#include <jpeglib.h>

#define MAX_BYTES (8 * 1024 * 1024)
#define SIDE 1568
#define RENDER_UID 65534

// Exit statuses the daemon logs as a bounded integer. 1 stays for a library that exits by itself.
enum {
    EXIT_ARGUMENTS = 10, EXIT_DESCRIPTORS = 11, EXIT_LIMITS = 12, EXIT_CHROOT = 13, EXIT_CAPABILITIES = 14,
    EXIT_IDENTITY = 15, EXIT_PARENT = 16, EXIT_NO_NEW_PRIVS = 17, EXIT_HANDLER = 18, EXIT_FILTER = 19,
    EXIT_READY = 20, EXIT_INPUT = 21, EXIT_DOCUMENT = 22, EXIT_PAGE = 23, EXIT_RENDER = 24, EXIT_OUTPUT = 25,
    EXIT_REFUSED_CALL = 77, EXIT_BLANK = 78, EXIT_NO_MEMORY = 79,
};

static void require(int ok, int status) {
    if (!ok) _exit(status);
}

// Cairo and Poppler skip an image whose buffer does not fit under RLIMIT_AS and still draw the
// rest of the page. Any failed allocation ends the helper instead. Two other partial pages remain:
// an image with a side of 32,767 px or more, and an image whose stream is cut short.
extern void *__libc_malloc(size_t);
extern void *__libc_calloc(size_t, size_t);
extern void *__libc_realloc(void *, size_t);
extern void *__libc_memalign(size_t, size_t);
extern void *__libc_valloc(size_t);
extern void *__libc_pvalloc(size_t);

static void *allocated(void *memory, int requested) {
    if (!memory && requested) _exit(EXIT_NO_MEMORY);
    return memory;
}

void *malloc(size_t size) { return allocated(__libc_malloc(size), size != 0); }
void *calloc(size_t count, size_t size) { return allocated(__libc_calloc(count, size), count != 0 && size != 0); }
void *realloc(void *memory, size_t size) { return allocated(__libc_realloc(memory, size), size != 0); }
void *memalign(size_t alignment, size_t size) { return allocated(__libc_memalign(alignment, size), size != 0); }
void *aligned_alloc(size_t alignment, size_t size) { return memalign(alignment, size); }
void *valloc(size_t size) { return allocated(__libc_valloc(size), size != 0); }
void *pvalloc(size_t size) { return allocated(__libc_pvalloc(size), 1); }

void *reallocarray(void *memory, size_t count, size_t size) {
    size_t total;
    if (__builtin_mul_overflow(count, size, &total)) _exit(EXIT_NO_MEMORY);
    return realloc(memory, total);
}

int posix_memalign(void **memory, size_t alignment, size_t size) {
    if (alignment < sizeof(void *) || (alignment & (alignment - 1))) return EINVAL;
    *memory = memalign(alignment, size);
    return 0;
}

static void limit(int resource, rlim_t value) {
    require(setrlimit(resource, &(struct rlimit){value, value}) == 0, EXIT_LIMITS);
}

static void refused(int signal, siginfo_t *info, void *context) {
    uint32_t number = htole32((uint32_t)info->si_syscall);
    ssize_t ignored = write(3, &number, sizeof number);
    (void)ignored;
    _exit(EXIT_REFUSED_CALL);
}

// Opens without any of these bits are read-only and allowed. Each bit alone gets EPERM.
static void open_reads(scmp_filter_ctx filter, int call, unsigned int arg) {
    const int bits[] = {O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_TMPFILE & ~O_DIRECTORY};
    for (size_t i = 0; i < sizeof bits / sizeof *bits; ++i)
        require(seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), call, 1,
            SCMP_CMP(arg, SCMP_CMP_MASKED_EQ, bits[i], bits[i])) == 0, EXIT_FILTER);
    require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, call, 1,
        SCMP_CMP(arg, SCMP_CMP_MASKED_EQ, O_ACCMODE | O_CREAT | O_TRUNC | (O_TMPFILE & ~O_DIRECTORY), 0)) == 0, EXIT_FILTER);
}

static void isolate(int parent) {
    require(close_range(4, ~0U, 0) == 0, EXIT_DESCRIPTORS);
    limit(RLIMIT_CORE, 0);
    limit(RLIMIT_FSIZE, 0);
    limit(RLIMIT_AS, 384 * 1024 * 1024);
    limit(RLIMIT_CPU, 4);
    limit(RLIMIT_NOFILE, 64);
    alarm(6);
    require(chroot("/opt/chickpea/page-root") == 0 && chdir("/") == 0, EXIT_CHROOT);
    int cap = 0;
    while (prctl(PR_CAPBSET_READ, cap, 0, 0, 0) >= 0)
        require(prctl(PR_CAPBSET_DROP, cap++, 0, 0, 0) == 0, EXIT_CAPABILITIES);
    require(cap > 0 && errno == EINVAL, EXIT_CAPABILITIES);
    // Becoming 65534 clears permitted, effective and ambient but keeps inheritable, which some
    // runtimes give root. Empty it and ambient while permitted still holds SETUID and SETGID.
    struct __user_cap_header_struct header = {.version = _LINUX_CAPABILITY_VERSION_3};
    struct __user_cap_data_struct sets[_LINUX_CAPABILITY_U32S_3];
    require(syscall(SYS_capget, &header, sets) == 0, EXIT_CAPABILITIES);
    for (int i = 0; i < _LINUX_CAPABILITY_U32S_3; ++i) sets[i].inheritable = 0;
    require(syscall(SYS_capset, &header, sets) == 0, EXIT_CAPABILITIES);
    require(prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0) == 0, EXIT_CAPABILITIES);
    require(setgroups(0, NULL) == 0 && setresgid(RENDER_UID, RENDER_UID, RENDER_UID) == 0, EXIT_IDENTITY);
    require(setresuid(RENDER_UID, RENDER_UID, RENDER_UID) == 0, EXIT_IDENTITY);
    // Changing credentials clears the parent-death signal. Arm it afterwards.
    require(prctl(PR_SET_PDEATHSIG, SIGKILL) == 0 && getppid() == parent, EXIT_PARENT);
    require(prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0, EXIT_NO_NEW_PRIVS);
    struct sigaction action = {.sa_sigaction = refused, .sa_flags = SA_SIGINFO};
    require(sigemptyset(&action.sa_mask) == 0 && sigaction(SIGSYS, &action, NULL) == 0, EXIT_HANDLER);
    scmp_filter_ctx filter = seccomp_init(SCMP_ACT_TRAP);
    require(filter != NULL, EXIT_FILTER);
    const int allowed[] = {
        SCMP_SYS(read), SCMP_SYS(write), SCMP_SYS(close), SCMP_SYS(lseek), SCMP_SYS(pread64),
        SCMP_SYS(fstat), SCMP_SYS(newfstatat), SCMP_SYS(statx), SCMP_SYS(getdents64),
        SCMP_SYS(readlinkat), SCMP_SYS(faccessat), SCMP_SYS(faccessat2), SCMP_SYS(getcwd),
        SCMP_SYS(munmap), SCMP_SYS(mremap), SCMP_SYS(madvise),
        SCMP_SYS(brk), SCMP_SYS(futex), SCMP_SYS(getrandom), SCMP_SYS(clock_gettime),
        SCMP_SYS(getpid), SCMP_SYS(gettid), SCMP_SYS(getuid), SCMP_SYS(geteuid),
        SCMP_SYS(exit), SCMP_SYS(exit_group),
#ifdef __x86_64__
        SCMP_SYS(access), SCMP_SYS(stat), SCMP_SYS(lstat), SCMP_SYS(readlink),
#endif
    };
    for (size_t i = 0; i < sizeof allowed / sizeof *allowed; ++i)
        require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, allowed[i], 0) == 0, EXIT_FILTER);
    // Fontconfig probes caches even when its font tree is read-only.
    const int optional[] = {
        SCMP_SYS(fstatfs), SCMP_SYS(statfs), SCMP_SYS(mkdirat),
        SCMP_SYS(unlinkat), SCMP_SYS(renameat), SCMP_SYS(renameat2), SCMP_SYS(linkat),
        SCMP_SYS(symlinkat), SCMP_SYS(fchmod), SCMP_SYS(fchmodat), SCMP_SYS(utimensat),
#ifdef __x86_64__
        SCMP_SYS(mkdir), SCMP_SYS(unlink), SCMP_SYS(rename), SCMP_SYS(link),
        SCMP_SYS(symlink), SCMP_SYS(chmod),
#endif
    };
    for (size_t i = 0; i < sizeof optional / sizeof *optional; ++i)
        require(seccomp_rule_add(filter, SCMP_ACT_ERRNO(EPERM), optional[i], 0) == 0, EXIT_FILTER);
    require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, SCMP_SYS(fcntl), 1, SCMP_A1(SCMP_CMP_EQ, F_SETFD)) == 0, EXIT_FILTER);
    require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, SCMP_SYS(fcntl), 1, SCMP_A1(SCMP_CMP_EQ, F_GETFL)) == 0, EXIT_FILTER);
    require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, SCMP_SYS(mmap), 1,
        SCMP_A2(SCMP_CMP_MASKED_EQ, PROT_EXEC, 0)) == 0, EXIT_FILTER);
    require(seccomp_rule_add(filter, SCMP_ACT_ALLOW, SCMP_SYS(mprotect), 1,
        SCMP_A2(SCMP_CMP_MASKED_EQ, PROT_EXEC, 0)) == 0, EXIT_FILTER);
#ifdef __x86_64__
    open_reads(filter, SCMP_SYS(open), 1);
#endif
    open_reads(filter, SCMP_SYS(openat), 2);
    require(seccomp_load(filter) == 0, EXIT_FILTER);
    require(write(3, "R", 1) == 1, EXIT_READY);
}

static int white(cairo_surface_t *surface) {
    for (int y = 0; y < cairo_image_surface_get_height(surface); ++y) {
        const uint32_t *row = (const uint32_t *)(cairo_image_surface_get_data(surface) + y * cairo_image_surface_get_stride(surface));
        for (int x = 0; x < cairo_image_surface_get_width(surface); ++x)
            if ((row[x] & 0xffffff) != 0xffffff) return 0;
    }
    return 1;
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
        require(jpeg_write_scanlines(&out, &row, 1) == 1, EXIT_OUTPUT);
    }
    jpeg_finish_compress(&out);
    jpeg_destroy_compress(&out);
    return jpeg;
}

int main(int argc, char **argv) {
    require(argc == 4, EXIT_ARGUMENTS);
    int page = atoi(argv[1]), pages = atoi(argv[2]);
    require(page > 0 && page <= pages && pages <= 100, EXIT_ARGUMENTS);
    isolate(atoi(argv[3]));
    unsigned char *data = malloc(MAX_BYTES + 1);
    size_t length = fread(data, 1, MAX_BYTES + 1, stdin);
    require(feof(stdin) && !ferror(stdin) && length <= MAX_BYTES && length >= 5 && !memcmp(data, "%PDF-", 5), EXIT_INPUT);
    GBytes *bytes = g_bytes_new_take(data, length);
    PopplerDocument *doc = poppler_document_new_from_bytes(bytes, NULL, NULL);
    require(doc && poppler_document_get_n_pages(doc) == pages, EXIT_DOCUMENT);
    PopplerPage *source = poppler_document_get_page(doc, page - 1);
    require(source != NULL, EXIT_PAGE);
    double w, h;
    poppler_page_get_size(source, &w, &h);
    require(isfinite(w) && isfinite(h) && w > 0 && h > 0, EXIT_PAGE);
    double scale = SIDE / fmax(w, h);
    require(isfinite(scale) && scale > 0, EXIT_PAGE);
    int width = (int)round(w * scale), height = (int)round(h * scale);
    require(width > 0 && height > 0 && width <= SIDE && height <= SIDE, EXIT_PAGE);
    cairo_surface_t *surface = cairo_image_surface_create(CAIRO_FORMAT_RGB24, width, height);
    cairo_t *canvas = cairo_create(surface);
    cairo_set_source_rgb(canvas, 1, 1, 1);
    cairo_paint(canvas);
    cairo_scale(canvas, scale, scale);
    poppler_page_render(source, canvas);
    cairo_surface_flush(surface);
    require(cairo_status(canvas) == CAIRO_STATUS_SUCCESS && cairo_surface_status(surface) == CAIRO_STATUS_SUCCESS, EXIT_RENDER);

    // A drop the allocation wrappers do not see still leaves the canvas white.
    if (white(surface) && poppler_page_get_image_mapping(source)) _exit(EXIT_BLANK);

    // Keep the original resolution on noisy scans. Claude converts above 512,000 bytes.
    unsigned long size = 0;
    unsigned char *jpeg = encode(surface, 82, &size);
    if (size > 512000) {
        free(jpeg);
        size = 0;
        jpeg = encode(surface, 60, &size);
    }
    require(size <= MAX_BYTES && fwrite(jpeg, 1, size, stdout) == size && fflush(stdout) == 0, EXIT_OUTPUT);
    _exit(0);
}
