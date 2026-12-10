{
  'targets': [{
    'target_name': 'fibers',
    'sources': ['native/fibers.cc', 'native/coroutine.cc', 'native/tls.cc', 'native/libcoro/coro.c'],
    # libcoro's hand-written x86-64 switch, and a 64 KiB guard region under every stack
    # (node-fibers: one page).
    'defines': ['CORO_ASM', 'CORO_GUARDPAGES=16'],
    'conditions': [
      ['OS != "linux" or target_arch != "x64"', {'type': 'none', 'sources': []}],
    ],
    # -fcf-protection=none: a compiler that turns CET on by default (Ubuntu's does) would mark the
    # addon as fit for shadow stacks, which switching stacks by hand is not. Without the mark,
    # glibc switches shadow stacks off when it loads the addon, or refuses to load it.
    'cflags': ['-fstack-protector-strong', '-fcf-protection=none'],
    'cflags_c': ['-std=gnu11', '-O2'],
    'cflags_cc': ['-O2', '-Wall', '-Wno-unused-parameter', '-Wno-cast-function-type', '-std=gnu++20'],
    'ldflags': ['-Wl,-z,relro,-z,now', '-Wl,-z,noexecstack'],
  }],
}
