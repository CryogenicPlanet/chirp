#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int sig_pipe[2] = { -1, -1 };
static volatile sig_atomic_t sig_flag = 0;

static void on_term_signal(int sig) {
    (void)sig;
    sig_flag = 1;
    if (sig_pipe[1] >= 0) {
        uint8_t b = 1;
        ssize_t ignored = write(sig_pipe[1], &b, 1);
        (void)ignored;
    }
}

int32_t keeper_signal_received(void) {
    return sig_flag != 0 ? 1 : 0;
}

static void set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD);
    if (flags >= 0) fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

static void set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL);
    if (flags >= 0) fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static void write_all_best_effort(int fd, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, buf + off, len - off);
        if (n > 0) {
            off += (size_t)n;
        } else if (n < 0 && errno == EINTR) {
            continue;
        } else {
            break;
        }
    }
}

int32_t keeper_install_signals(void) {
    signal(SIGPIPE, SIG_IGN);
    if (pipe(sig_pipe) != 0) return -errno;
    set_cloexec(sig_pipe[0]);
    set_cloexec(sig_pipe[1]);
    set_nonblock(sig_pipe[0]);
    set_nonblock(sig_pipe[1]);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_term_signal;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    if (sigaction(SIGTERM, &sa, NULL) != 0) return -errno;
    if (sigaction(SIGINT, &sa, NULL) != 0) return -errno;
    return 0;
}

static char **split_nul_blob(const uint8_t *blob, size_t len) {
    size_t count = 0;
    for (size_t i = 0; i < len; i++) {
        if (blob[i] == 0) count++;
    }
    char **vec = (char **)calloc(count + 1, sizeof(char *));
    if (!vec) return NULL;
    size_t idx = 0;
    size_t start = 0;
    for (size_t i = 0; i < len; i++) {
        if (blob[i] == 0) {
            size_t slen = i - start;
            char *copy = (char *)malloc(slen + 1);
            if (!copy) {
                for (size_t j = 0; j < idx; j++) free(vec[j]);
                free(vec);
                return NULL;
            }
            if (slen > 0) memcpy(copy, blob + start, slen);
            copy[slen] = '\0';
            vec[idx++] = copy;
            start = i + 1;
        }
    }
    vec[idx] = NULL;
    return vec;
}

static void free_str_vec(char **vec) {
    if (!vec) return;
    for (size_t i = 0; vec[i] != NULL; i++) free(vec[i]);
    free(vec);
}

int32_t keeper_spawn(
    const uint8_t *argv_blob, size_t argv_len,
    const uint8_t *env_blob, size_t env_len,
    const uint8_t *cwd_bytes, size_t cwd_len,
    int32_t *out_stdout_fd,
    int32_t *out_stderr_fd
) {
    char **argv = split_nul_blob(argv_blob, argv_len);
    char **envp = split_nul_blob(env_blob, env_len);
    char *cwd = (char *)malloc(cwd_len + 1);
    if (!argv || !argv[0] || !envp || !cwd) {
        free_str_vec(argv);
        free_str_vec(envp);
        free(cwd);
        return -ENOMEM;
    }
    if (cwd_len > 0) memcpy(cwd, cwd_bytes, cwd_len);
    cwd[cwd_len] = '\0';

    int out_pipe[2] = { -1, -1 };
    int err_pipe[2] = { -1, -1 };
    int exec_pipe[2] = { -1, -1 };
    if (pipe(out_pipe) != 0 || pipe(err_pipe) != 0 || pipe(exec_pipe) != 0) {
        int e = errno;
        if (out_pipe[0] >= 0) { close(out_pipe[0]); close(out_pipe[1]); }
        if (err_pipe[0] >= 0) { close(err_pipe[0]); close(err_pipe[1]); }
        if (exec_pipe[0] >= 0) { close(exec_pipe[0]); close(exec_pipe[1]); }
        free_str_vec(argv);
        free_str_vec(envp);
        free(cwd);
        return -e;
    }
    set_cloexec(out_pipe[0]);
    set_cloexec(out_pipe[1]);
    set_cloexec(err_pipe[0]);
    set_cloexec(err_pipe[1]);
    set_cloexec(exec_pipe[0]);
    set_cloexec(exec_pipe[1]);

    pid_t pid = fork();
    if (pid < 0) {
        int e = errno;
        close(out_pipe[0]); close(out_pipe[1]);
        close(err_pipe[0]); close(err_pipe[1]);
        close(exec_pipe[0]); close(exec_pipe[1]);
        free_str_vec(argv);
        free_str_vec(envp);
        free(cwd);
        return -e;
    }
    if (pid == 0) {
        signal(SIGTERM, SIG_DFL);
        signal(SIGINT, SIG_DFL);
        signal(SIGPIPE, SIG_DFL);
        setsid();
        int devnull = open("/dev/null", O_RDONLY);
        if (devnull >= 0) {
            dup2(devnull, STDIN_FILENO);
            if (devnull > STDERR_FILENO) close(devnull);
        }
        dup2(out_pipe[1], STDOUT_FILENO);
        dup2(err_pipe[1], STDERR_FILENO);
        close(out_pipe[0]); close(out_pipe[1]);
        close(err_pipe[0]); close(err_pipe[1]);
        close(exec_pipe[0]);
        if (sig_pipe[0] >= 0) close(sig_pipe[0]);
        if (sig_pipe[1] >= 0) close(sig_pipe[1]);

        if (chdir(cwd) != 0) {
            int32_t err = errno;
            ssize_t ignored = write(exec_pipe[1], &err, sizeof(err));
            (void)ignored;
            _exit(127);
        }
        execve(argv[0], argv, envp);
        int32_t err = errno;
        ssize_t ignored = write(exec_pipe[1], &err, sizeof(err));
        (void)ignored;
        _exit(127);
    }

    close(out_pipe[1]);
    close(err_pipe[1]);
    close(exec_pipe[1]);
    free_str_vec(argv);
    free_str_vec(envp);
    free(cwd);

    int32_t child_err = 0;
    ssize_t n = read(exec_pipe[0], &child_err, sizeof(child_err));
    close(exec_pipe[0]);
    if (n > 0) {
        int st = 0;
        waitpid(pid, &st, 0);
        close(out_pipe[0]);
        close(err_pipe[0]);
        return child_err > 0 ? -child_err : -ENOENT;
    }

    set_nonblock(out_pipe[0]);
    set_nonblock(err_pipe[0]);
    set_nonblock(STDIN_FILENO);
    *out_stdout_fd = out_pipe[0];
    *out_stderr_fd = err_pipe[0];
    return (int32_t)pid;
}

static int drain_fd(int src_fd, int dst_fd) {
    uint8_t buf[8192];
    for (;;) {
        ssize_t n = read(src_fd, buf, sizeof(buf));
        if (n > 0) {
            write_all_best_effort(dst_fd, buf, (size_t)n);
        } else if (n == 0) {
            return 1; // EOF
        } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
            return 0;
        } else if (errno == EINTR) {
            continue;
        } else {
            return 1;
        }
    }
}

int32_t keeper_poll_loop(int32_t pid, int32_t out_fd, int32_t err_fd, int32_t *out_child_exited) {
    int out_open = out_fd >= 0;
    int err_open = err_fd >= 0;
    *out_child_exited = 0;

    for (;;) {
        int status = 0;
        pid_t w = waitpid((pid_t)pid, &status, WNOHANG);
        if (w == (pid_t)pid || (w < 0 && errno == ECHILD)) {
            if (out_open) drain_fd(out_fd, STDOUT_FILENO);
            if (err_open) drain_fd(err_fd, STDERR_FILENO);
            *out_child_exited = 1;
            return 0;
        }

        struct pollfd fds[4];
        nfds_t nfds = 0;
        int idx_in = -1, idx_sig = -1, idx_out = -1, idx_err = -1;

        idx_in = (int)nfds;
        fds[nfds].fd = STDIN_FILENO;
        fds[nfds].events = POLLIN;
        fds[nfds].revents = 0;
        nfds++;

        if (sig_pipe[0] >= 0) {
            idx_sig = (int)nfds;
            fds[nfds].fd = sig_pipe[0];
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            nfds++;
        }
        if (out_open) {
            idx_out = (int)nfds;
            fds[nfds].fd = out_fd;
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            nfds++;
        }
        if (err_open) {
            idx_err = (int)nfds;
            fds[nfds].fd = err_fd;
            fds[nfds].events = POLLIN;
            fds[nfds].revents = 0;
            nfds++;
        }

        int rc = poll(fds, nfds, 25);
        if (rc < 0 && errno != EINTR) return -errno;

        if (idx_out >= 0 && (fds[idx_out].revents & (POLLIN | POLLHUP | POLLERR))) {
            if (drain_fd(out_fd, STDOUT_FILENO)) out_open = 0;
        }
        if (idx_err >= 0 && (fds[idx_err].revents & (POLLIN | POLLHUP | POLLERR))) {
            if (drain_fd(err_fd, STDERR_FILENO)) err_open = 0;
        }
        if (idx_sig >= 0 && (fds[idx_sig].revents & POLLIN)) {
            return 1; // SIGTERM / SIGINT
        }
        if (idx_in >= 0 && (fds[idx_in].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL))) {
            uint8_t discard[256];
            ssize_t n = read(STDIN_FILENO, discard, sizeof(discard));
            if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
                return 2; // stdin EOF
            }
            if ((fds[idx_in].revents & (POLLHUP | POLLERR | POLLNVAL)) && n <= 0) {
                return 2;
            }
        }
    }
}

void keeper_drain_stderr(int32_t err_fd, int32_t max_ms) {
    if (err_fd < 0) return;
    struct timespec start;
    clock_gettime(CLOCK_MONOTONIC, &start);
    for (;;) {
        if (drain_fd(err_fd, STDERR_FILENO)) break;
        struct timespec now;
        clock_gettime(CLOCK_MONOTONIC, &now);
        int64_t elapsed = (now.tv_sec - start.tv_sec) * 1000 + (now.tv_nsec - start.tv_nsec) / 1000000;
        if (elapsed >= max_ms) break;
        struct pollfd pfd = { .fd = err_fd, .events = POLLIN, .revents = 0 };
        int wait_ms = (int)(max_ms - elapsed);
        if (wait_ms > 50) wait_ms = 50;
        int rc = poll(&pfd, 1, wait_ms);
        if (rc <= 0 && errno != EINTR) continue;
    }
}

void keeper_close_fd(int32_t fd) {
    if (fd >= 0) close(fd);
}

int32_t keeper_kill_group(int32_t pid, int32_t sig) {
    if (pid <= 0) return -EINVAL;
    if (kill((pid_t)(-pid), sig) == 0) return 0;
    return -errno;
}

int32_t keeper_waitpid_nonblock(int32_t pid) {
    int status = 0;
    pid_t w = waitpid((pid_t)pid, &status, WNOHANG);
    if (w == (pid_t)pid) return 1;
    if (w == 0) return 0;
    if (errno == ECHILD) return 1;
    return -errno;
}

int32_t keeper_errno_esrch(void) { return ESRCH; }
int32_t keeper_sigterm(void) { return SIGTERM; }
int32_t keeper_sigkill(void) { return SIGKILL; }

static char *to_cstr(const uint8_t *bytes, size_t len) {
    char *s = (char *)malloc(len + 1);
    if (!s) return NULL;
    if (len > 0) memcpy(s, bytes, len);
    s[len] = '\0';
    return s;
}

int32_t keeper_realpath(const uint8_t *path_bytes, size_t path_len, uint8_t *out, size_t cap) {
    char *p = to_cstr(path_bytes, path_len);
    if (!p) return -ENOMEM;
    char resolved[PATH_MAX];
    char *r = realpath(p, resolved);
    int e = errno;
    free(p);
    if (!r) return -e;
    size_t rlen = strlen(resolved);
    if (rlen > cap) return -ENAMETOOLONG;
    memcpy(out, resolved, rlen);
    return (int32_t)rlen;
}

int32_t keeper_lstat_info(const uint8_t *path_bytes, size_t path_len, int32_t *mode_out) {
    char *p = to_cstr(path_bytes, path_len);
    if (!p) return -ENOMEM;
    struct stat st;
    int rc = lstat(p, &st);
    int e = errno;
    free(p);
    if (rc != 0) return -e;
    *mode_out = (int32_t)(st.st_mode & 07777);
    if (S_ISREG(st.st_mode)) return 1;
    if (S_ISDIR(st.st_mode)) return 2;
    if (S_ISLNK(st.st_mode)) return 3;
    return 4;
}

int32_t keeper_chown_chmod(const uint8_t *path_bytes, size_t path_len, int32_t uid, int32_t gid, int32_t mode) {
    char *p = to_cstr(path_bytes, path_len);
    if (!p) return -ENOMEM;
    int rc = 0;
    if (uid >= 0 && gid >= 0) {
        if (chown(p, (uid_t)uid, (gid_t)gid) != 0) rc = -errno;
    }
    if (rc == 0 && mode >= 0) {
        if (chmod(p, (mode_t)mode) != 0) rc = -errno;
    }
    free(p);
    return rc;
}

int32_t keeper_mkdir_mode(const uint8_t *path_bytes, size_t path_len, int32_t mode) {
    char *p = to_cstr(path_bytes, path_len);
    if (!p) return -ENOMEM;
    int rc = mkdir(p, (mode_t)mode) == 0 ? 0 : -errno;
    free(p);
    return rc;
}

int32_t keeper_unlink_path(const uint8_t *path_bytes, size_t path_len) {
    char *p = to_cstr(path_bytes, path_len);
    if (!p) return -ENOMEM;
    int rc = unlink(p) == 0 ? 0 : -errno;
    free(p);
    return rc;
}

int32_t keeper_rmdir_path(const uint8_t *path_bytes, size_t path_len) {
    char *p = to_cstr(path_bytes, path_len);
    if (!p) return -ENOMEM;
    int rc = rmdir(p) == 0 ? 0 : -errno;
    free(p);
    return rc;
}

int32_t keeper_symlink_path(const uint8_t *target_bytes, size_t target_len, const uint8_t *link_bytes, size_t link_len) {
    char *t = to_cstr(target_bytes, target_len);
    char *l = to_cstr(link_bytes, link_len);
    if (!t || !l) { free(t); free(l); return -ENOMEM; }
    int rc = symlink(t, l) == 0 ? 0 : -errno;
    free(t);
    free(l);
    return rc;
}

int32_t keeper_copy_file(const uint8_t *src_bytes, size_t src_len, const uint8_t *dst_bytes, size_t dst_len) {
    char *src = to_cstr(src_bytes, src_len);
    char *dst = to_cstr(dst_bytes, dst_len);
    if (!src || !dst) { free(src); free(dst); return -ENOMEM; }
    int in_fd = open(src, O_RDONLY);
    if (in_fd < 0) { int e = errno; free(src); free(dst); return -e; }
    int out_fd = open(dst, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (out_fd < 0) { int e = errno; close(in_fd); free(src); free(dst); return -e; }
    uint8_t buf[65536];
    int rc = 0;
    for (;;) {
        ssize_t n = read(in_fd, buf, sizeof(buf));
        if (n == 0) break;
        if (n < 0) {
            if (errno == EINTR) continue;
            rc = -errno;
            break;
        }
        size_t off = 0;
        while (off < (size_t)n) {
            ssize_t w = write(out_fd, buf + off, (size_t)n - off);
            if (w > 0) off += (size_t)w;
            else if (w < 0 && errno == EINTR) continue;
            else { rc = -errno; break; }
        }
        if (rc != 0) break;
    }
    close(in_fd);
    if (close(out_fd) != 0 && rc == 0) rc = -errno;
    free(src);
    free(dst);
    return rc;
}

int32_t keeper_write_receipt_atomic(
    const uint8_t *receipt_bytes, size_t receipt_len,
    const uint8_t *attempt_bytes, size_t attempt_len,
    int32_t isolated
) {
    char *receipt = to_cstr(receipt_bytes, receipt_len);
    if (!receipt) return -ENOMEM;
    char *tmp = (char *)malloc(receipt_len + 5);
    if (!tmp) { free(receipt); return -ENOMEM; }
    memcpy(tmp, receipt, receipt_len);
    memcpy(tmp + receipt_len, ".tmp", 5);

    int fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) { int e = errno; free(tmp); free(receipt); return -e; }
    size_t off = 0;
    while (off < attempt_len) {
        ssize_t w = write(fd, attempt_bytes + off, attempt_len - off);
        if (w > 0) off += (size_t)w;
        else if (w < 0 && errno == EINTR) continue;
        else { int e = errno; close(fd); unlink(tmp); free(tmp); free(receipt); return -e; }
    }
    if (isolated) {
        if (fchown(fd, 1000, 1000) != 0) {
            int e = errno; close(fd); unlink(tmp); free(tmp); free(receipt); return -e;
        }
    }
    if (fsync(fd) != 0) {
        int e = errno; close(fd); unlink(tmp); free(tmp); free(receipt); return -e;
    }
    if (close(fd) != 0) {
        int e = errno; unlink(tmp); free(tmp); free(receipt); return -e;
    }
    if (rename(tmp, receipt) != 0) {
        int e = errno; unlink(tmp); free(tmp); free(receipt); return -e;
    }
    free(tmp);

    // fsync parent directory
    char *slash = strrchr(receipt, '/');
    char *dir = NULL;
    if (slash == NULL) {
        dir = strdup(".");
    } else if (slash == receipt) {
        dir = strdup("/");
    } else {
        size_t dlen = (size_t)(slash - receipt);
        dir = (char *)malloc(dlen + 1);
        if (dir) { memcpy(dir, receipt, dlen); dir[dlen] = '\0'; }
    }
    free(receipt);
    if (!dir) return -ENOMEM;
    int dfd = open(dir, O_RDONLY);
    free(dir);
    if (dfd < 0) return -errno;
    int rc = fsync(dfd) == 0 ? 0 : -errno;
    close(dfd);
    return rc;
}

int32_t keeper_resolve_exec(const uint8_t *name_bytes, size_t name_len, const uint8_t *path_bytes, size_t path_len, uint8_t *out, size_t cap) {
    char *name = to_cstr(name_bytes, name_len);
    if (!name) return -ENOMEM;
    if (strchr(name, '/') != NULL) {
        if (access(name, X_OK) == 0) {
            if (name_len > cap) { free(name); return -ENAMETOOLONG; }
            memcpy(out, name, name_len);
            free(name);
            return (int32_t)name_len;
        }
        free(name);
        return -ENOENT;
    }
    char *path_env = to_cstr(path_bytes, path_len);
    if (!path_env) { free(name); return -ENOMEM; }
    char *cursor = path_env;
    while (cursor != NULL) {
        char *colon = strchr(cursor, ':');
        size_t dlen = colon ? (size_t)(colon - cursor) : strlen(cursor);
        char candidate[PATH_MAX];
        if (dlen > 0 && dlen + 1 + name_len < sizeof(candidate)) {
            memcpy(candidate, cursor, dlen);
            candidate[dlen] = '/';
            memcpy(candidate + dlen + 1, name, name_len + 1);
            if (access(candidate, X_OK) == 0) {
                size_t clen = dlen + 1 + name_len;
                if (clen > cap) { free(name); free(path_env); return -ENAMETOOLONG; }
                memcpy(out, candidate, clen);
                free(name);
                free(path_env);
                return (int32_t)clen;
            }
        }
        cursor = colon ? colon + 1 : NULL;
    }
    free(name);
    free(path_env);
    return -ENOENT;
}
