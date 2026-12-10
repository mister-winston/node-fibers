// See tls.h.
#include "tls.h"

#include <cxxabi.h>
#include <elf.h>
#include <fcntl.h>
#include <link.h>
#include <unistd.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>

namespace fibers {

namespace {

struct Rule {
  const char* name;  // demangled; a trailing '*' means prefix match
  TlsClass cls;
  TlsRole role;
  const char* why;
  bool added_for_node26 = false;  // documentation: first seen in Node 26
};

// Every TLS symbol of the executable must match one rule, else loading is
// refused. Evidence for each class: V8 13.6.233.17 (Node 24) and 14.6
// (Node 26) sources, cited in each rule below.
const Rule kRules[] = {
    // --- V8: the identity of the "thread" (swap) ---------------------------
    {"v8::internal::(anonymous namespace)::thread_id", TlsClass::kSwap,
     TlsRole::kThreadId,
     "ThreadId::Current(): Locker/ThreadManager ownership, archived thread "
     "state and PerIsolateThreadData are keyed by it; 0 = assign a new id"},
    {"v8::base::(anonymous namespace)::thread_stack_start", TlsClass::kSwap,
     TlsRole::kStackStart,
     "base::Stack::GetStackStart() cache: StackGuard JS limit for a new "
     "thread, heap::base::Stack start (cppgc conservative stack scan) set by "
     "Isolate::Enter, wasm central-stack view"},
    {"v8::internal::(anonymous namespace)::current_per_thread_assert_data",
     TlsClass::kSwap, TlsRole::kAssertData,
     "PerThreadAssertScope bits (Disallow/AllowHeapAllocation, ...): scoped "
     "per stack"},
    {"v8::internal::wasm::(anonymous namespace)::current_code_refs_scope",
     TlsClass::kSwap, TlsRole::kNone,
     "WasmCodeRefScope chain: linked list of scopes on the current stack"},
    // --- V8: set by Isolate::Enter / Exit (SetIsolateThreadLocals) ---------
    {"v8::internal::g_current_isolate_", TlsClass::kEnterManaged,
     TlsRole::kCurrentIsolate, "Isolate::SetIsolateThreadLocals"},
    {"v8::internal::g_current_per_isolate_thread_data_",
     TlsClass::kEnterManaged, TlsRole::kNone,
     "Isolate::SetIsolateThreadLocals"},
    {"v8::internal::(anonymous namespace)::current_marking_barrier",
     TlsClass::kEnterManaged, TlsRole::kNone,
     "WriteBarrier::SetForThread from SetIsolateThreadLocals"},
    // --- V8: must be empty at a switch -------------------------------------
    {"v8::internal::g_current_local_heap_", TlsClass::kEnterManaged,
     TlsRole::kNone,
     "V8 13.6: only background LocalHeaps set it (null on the JS thread); "
     "V8 14.6: also SetIsolateThreadLocals (main thread LocalHeap). Null "
     "after a full Exit in both"},
    {"v8::internal::(anonymous namespace)::pending_layout_change_object_address",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "between NotifyObjectLayoutChange and the end of the change, no JS"},
    {"v8::internal::trap_handler::g_thread_in_wasm_code", TlsClass::kMustBeZero,
     TlsRole::kNone, "set only while wasm code runs; we are in C++"},
    {"v8::internal::trap_handler::TrapHandlerGuard::is_active_",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "set only inside the trap handler (signal handler)", true},
    {"v8::internal::(anonymous namespace)::tls_singleton_taken",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "assembler buffer in use (code generation), no JS"},
    {"v8::internal::(anonymous namespace)::tls_singleton_storage",
     TlsClass::kLeave, TlsRole::kNone, "buffer, guarded by tls_singleton_taken"},
    {"v8::base::ContextualVariable<v8::internal::compiler::turboshaft::*",
     TlsClass::kMustBeZero, TlsRole::kNone,
     "Turboshaft compile-time scopes (Tracing, TypeInferenceReducerArgs)"},
    {"v8::internal::maglev::thread_graph_labeller", TlsClass::kMustBeZero,
     TlsRole::kNone, "Maglev graph printing scope during compilation", true},
    {"v8::internal::wasm::wasm_traces_object", TlsClass::kLeave, TlsRole::kNone,
     "LeakyObject for wasm memory tracing (testing flags only)", true},
    {"v8::base::OS::GetCurrentThreadId()::id", TlsClass::kLeave, TlsRole::kNone,
     "OS thread id cache: still the same OS thread"},
    {"guard variable for v8::base::OS::GetCurrentThreadId()::id",
     TlsClass::kLeave, TlsRole::kNone, "init guard"},
    // --- Node ---------------------------------------------------------------
    {"node::crypto::root_cert_store", TlsClass::kLeave, TlsRole::kNone,
     "per OS thread root cert store: same OS thread, which is what Node "
     "expects (approach B had to route TLS to the root thread)"},
    {"node::crypto::root_certs_from_users", TlsClass::kLeave, TlsRole::kNone,
     "same"},
    {"node::crypto::has_cleanup_hook", TlsClass::kLeave, TlsRole::kNone,
     "same"},
    {"node::thread_local_modpending", TlsClass::kMustBeZero, TlsRole::kNone,
     "set between dlopen and module registration, no JS"},
    {"node::is_retrieving_js_stacktrace", TlsClass::kSwap, TlsRole::kNone,
     "recursion guard while printing a fatal error's JS stack"},
    {"node::is_in_uncaught_exception", TlsClass::kSwap, TlsRole::kNone,
     "recursion guard around 'uncaughtException' handlers, which run JS "
     "that could park"},
    {"node::handle_cleanup_depth", TlsClass::kLeave, TlsRole::kNone,
     "set by the root during Environment::CleanupHandles; fibers resumed "
     "there run inside it", true},
    {"node::InitializePrimordials(*", TlsClass::kLeave, TlsRole::kNone,
     "per thread BuiltinLoader cache"},
    {"guard variable for node::InitializePrimordials(*", TlsClass::kLeave,
     TlsRole::kNone, "init guard"},
    {"__tls_guard", TlsClass::kLeave, TlsRole::kNone,
     "compiler TLS init guard"},
    // --- third-party libraries without JS callbacks --------------------------
    {"absl::*", TlsClass::kLeave, TlsRole::kNone, "Abseil caches"},
    {"guard variable for absl::*", TlsClass::kLeave, TlsRole::kNone, ""},
    {"lexer::*", TlsClass::kLeave, TlsRole::kNone, "parser error slots"},
    {"spdlog::*", TlsClass::kLeave, TlsRole::kNone, "logging context"},
    {"guard variable for spdlog::*", TlsClass::kLeave, TlsRole::kNone, ""},
    {"std::*", TlsClass::kLeave, TlsRole::kNone,
     "Rust std (temporal_rs) thread state; no JS callbacks"},
};

bool Matches(const char* pattern, const std::string& name) {
  size_t n = strlen(pattern);
  if (n > 0 && pattern[n - 1] == '*') return name.compare(0, n - 1, pattern, n - 1) == 0;
  return name == pattern;
}

std::string Demangle(const char* sym) {
  int status = 0;
  char* d = abi::__cxa_demangle(sym, nullptr, nullptr, &status);
  if (status != 0 || d == nullptr) {
    // LTO-split symbols (Rust std in Node 26): "<mangled>.0" -> retry without.
    const char* dot = strrchr(sym, '.');
    if (dot != nullptr && dot != sym) return Demangle(std::string(sym, dot).c_str());
    return sym;
  }
  std::string out(d);
  free(d);
  return out;
}

bool PRead(int fd, void* buf, size_t len, off_t off) {
  char* p = static_cast<char*>(buf);
  while (len > 0) {
    ssize_t r = pread(fd, p, len, off);
    if (r <= 0) return false;
    p += r;
    len -= r;
    off += r;
  }
  return true;
}

struct TlsModuleInfo {
  bool found = false;
  void* tls_data = nullptr;  // this thread's TLS block of the executable
  size_t memsz = 0, align = 0;
};

int FindMainTls(struct dl_phdr_info* info, size_t, void* data) {
  auto* out = static_cast<TlsModuleInfo*>(data);
  if (info->dlpi_tls_modid != 1) return 0;
  out->found = true;
  out->tls_data = info->dlpi_tls_data;
  for (int i = 0; i < info->dlpi_phnum; i++) {
    if (info->dlpi_phdr[i].p_type == PT_TLS) {
      out->memsz = info->dlpi_phdr[i].p_memsz;
      out->align = info->dlpi_phdr[i].p_align;
    }
  }
  return 1;
}

}  // namespace

TlsLayout DiscoverTls() {
  TlsLayout out;
  TlsModuleInfo mod;
  dl_iterate_phdr(FindMainTls, &mod);
  if (!mod.found || mod.tls_data == nullptr) {
    out.error = "the executable has no TLS block (dl_iterate_phdr modid 1)";
    return out;
  }
  char* tp = ThreadPointer();
  // Cross-check with the x86-64 variant II formula: the executable's block
  // ends at the thread pointer.
  size_t align = mod.align ? mod.align : 1;
  size_t rounded = (mod.memsz + align - 1) / align * align;
  if (static_cast<char*>(mod.tls_data) != tp - rounded) {
    out.error = "the executable's TLS block is not where TLS variant II puts it";
    return out;
  }

  int fd = open("/proc/self/exe", O_RDONLY | O_CLOEXEC);
  if (fd < 0) {
    out.error = "cannot open /proc/self/exe";
    return out;
  }
  std::unique_ptr<int, void (*)(int*)> closer(&fd, [](int* f) { close(*f); });
  Elf64_Ehdr eh;
  if (!PRead(fd, &eh, sizeof eh, 0) || memcmp(eh.e_ident, ELFMAG, SELFMAG) != 0 ||
      eh.e_ident[EI_CLASS] != ELFCLASS64 || eh.e_machine != EM_X86_64) {
    out.error = "/proc/self/exe is not an x86-64 ELF64 file";
    return out;
  }
  std::vector<Elf64_Shdr> sh(eh.e_shnum);
  if (!PRead(fd, sh.data(), sizeof(Elf64_Shdr) * eh.e_shnum, eh.e_shoff)) {
    out.error = "cannot read section headers";
    return out;
  }
  const Elf64_Shdr* symtab = nullptr;
  for (auto& s : sh) {
    if (s.sh_type == SHT_SYMTAB) symtab = &s;
  }
  if (symtab == nullptr) {
    out.error =
        "the node executable has no .symtab (stripped binary); fibers "
        "needs it to find V8's thread-locals";
    return out;
  }
  if (symtab->sh_link >= sh.size()) {
    out.error = ".symtab has no string table";
    return out;
  }
  const Elf64_Shdr& strtab = sh[symtab->sh_link];
  std::vector<char> strings(strtab.sh_size);
  if (!PRead(fd, strings.data(), strings.size(), strtab.sh_offset)) {
    out.error = "cannot read .strtab";
    return out;
  }
  strings.push_back('\0');
  size_t count = symtab->sh_size / sizeof(Elf64_Sym);
  // Read in chunks: .symtab of node is ~10-20 MB.
  const size_t kChunk = 65536;
  std::vector<Elf64_Sym> buf(kChunk);
  for (size_t base = 0; base < count; base += kChunk) {
    size_t n = std::min(kChunk, count - base);
    if (!PRead(fd, buf.data(), n * sizeof(Elf64_Sym),
               symtab->sh_offset + base * sizeof(Elf64_Sym))) {
      out.error = "cannot read .symtab";
      return out;
    }
    for (size_t i = 0; i < n; i++) {
      const Elf64_Sym& s = buf[i];
      if (ELF64_ST_TYPE(s.st_info) != STT_TLS || s.st_shndx == SHN_UNDEF) continue;
      if (s.st_name >= strings.size()) continue;
      TlsVar v;
      v.name = Demangle(&strings[s.st_name]);
      v.size = s.st_size;
      v.tp_offset = (static_cast<char*>(mod.tls_data) + s.st_value) - tp;
      bool matched = false;
      for (const Rule& r : kRules) {
        if (Matches(r.name, v.name)) {
          v.cls = r.cls;
          v.role = r.role;
          v.why = r.why;
          matched = true;
          break;
        }
      }
      bool dup = false;
      for (auto& e : out.vars) {
        if (e.name == v.name && e.tp_offset == v.tp_offset) dup = true;
      }
      if (dup) continue;
      if (!matched) out.unknown.push_back(v.name);
      out.vars.push_back(v);
    }
  }
  return out;
}


// ---------------------------------------------------------------------------
// Swapping and checking (process-wide layout, computed once).
// ---------------------------------------------------------------------------
namespace {

[[noreturn]] void Fatal(const std::string& msg) {
  fprintf(stderr, "fibers: FATAL: %s\n", msg.c_str());
  fflush(stderr);
  abort();
}

bool EnvFlag(const char* name) {
  const char* e = getenv(name);
  return e != nullptr && strcmp(e, "1") == 0;
}

// ---------------------------------------------------------------------------
// Thread-local layout (process-wide, computed once).
// ---------------------------------------------------------------------------
struct SwapSlot {
  intptr_t tp_offset;
  size_t size;
  size_t image_offset;
  TlsRole role;
};
struct CheckSlot {
  intptr_t tp_offset;
  size_t size;
  const char* name;
};

std::vector<SwapSlot> g_swap;
std::vector<CheckSlot> g_must_be_zero;   // checked before every switch
std::vector<CheckSlot> g_enter_managed;  // checked after a full Exit
intptr_t g_current_isolate_offset = 0;
intptr_t g_stack_start_offset = 0;
uint8_t g_assert_data_initial[8];
bool g_skip_checks = false;  // FIBERS_NO_CHECKS=1 (diagnostics only)
std::string g_layout_report;

bool AllZero(const char* p, size_t n) {
  for (size_t i = 0; i < n; i++)
    if (p[i] != 0) return false;
  return true;
}

// The name of the first non-empty variable, or nullptr.
const char* FirstNonZero(const std::vector<CheckSlot>& slots) {
  char* tp = ThreadPointer();
  for (const CheckSlot& c : slots) {
    if (!AllZero(tp + c.tp_offset, c.size)) return c.name;
  }
  return nullptr;
}

void CheckBeforeSwitchImpl() {
  if (g_skip_checks) return;
  if (const char* bad = FirstNonZero(g_must_be_zero)) {
    Fatal(std::string("thread-local '") + bad +
          "' is not empty at a fiber switch; V8 state that fibers cannot "
          "move between fibers");
  }
}

void CheckAfterExitImpl() {
  if (g_skip_checks) return;
  if (const char* bad = FirstNonZero(g_enter_managed)) {
    Fatal(std::string("thread-local '") + bad +
          "' is still set after the isolate was fully exited");
  }
}

const char* ClassName(TlsClass c) {
  switch (c) {
    case TlsClass::kSwap: return "swap";
    case TlsClass::kEnterManaged: return "enter-managed";
    case TlsClass::kMustBeZero: return "must-be-zero";
    case TlsClass::kLeave: return "leave";
  }
  return "?";
}

// Builds the layout once per process. Returns an error message or "".
std::string SetUpLayout() {
  static std::once_flag once;
  static std::string error;
  std::call_once(once, [] {
    g_skip_checks = EnvFlag("FIBERS_NO_CHECKS");
    TlsLayout layout = DiscoverTls();
    if (!layout.error.empty()) {
      error = layout.error;
      return;
    }
    for (const TlsVar& v : layout.vars) {
      char line[512];
      snprintf(line, sizeof line, "%-14s %+6ld %3zu %s\n", ClassName(v.cls),
               static_cast<long>(v.tp_offset), v.size, v.name.c_str());
      g_layout_report += line;
    }
    if (!layout.unknown.empty() && !EnvFlag("FIBERS_ALLOW_UNKNOWN_TLS")) {
      error = "refusing to load: this node binary has thread-local variables "
              "that fibers does not know: ";
      for (size_t i = 0; i < layout.unknown.size(); i++) {
        if (i) error += ", ";
        error += layout.unknown[i];
      }
      error += ". They must be classified in native/tls.cc (swap / must-be-zero "
               "/ leave) after reading their V8/Node source.";
      return;
    }
    size_t image_off = 0;
    int isolates = 0, tids = 0, stacks = 0, assert_datas = 0;
    for (const TlsVar& v : layout.vars) {
      // Expected sizes, so that a type change in V8 is noticed.
      size_t want = v.role == TlsRole::kThreadId         ? 4
                    : v.role == TlsRole::kStackStart     ? 8
                    : v.role == TlsRole::kAssertData     ? 4
                    : v.role == TlsRole::kCurrentIsolate ? 8
                                                         : 0;
      if (want != 0 && v.size != want) {
        error = "unexpected size of the thread-local " + v.name;
        return;
      }
      if (v.cls != TlsClass::kLeave && v.size > 16) {
        error = "unexpectedly large swapped/checked thread-local " + v.name;
        return;
      }
      if (v.role == TlsRole::kCurrentIsolate) {
        g_current_isolate_offset = v.tp_offset;
        isolates++;
      }
      if (v.role == TlsRole::kThreadId) tids++;
      if (v.role == TlsRole::kStackStart) {
        g_stack_start_offset = v.tp_offset;
        stacks++;
      }
      if (v.role == TlsRole::kAssertData) assert_datas++;
      switch (v.cls) {
        case TlsClass::kSwap:
          if (image_off + v.size > kTlsImageSize) {
            error = "too many swapped thread-locals";
            return;
          }
          if (v.role == TlsRole::kAssertData) {
            memcpy(g_assert_data_initial, ThreadPointer() + v.tp_offset, v.size);
          }
          g_swap.push_back({v.tp_offset, v.size, image_off, v.role});
          image_off += (v.size + 7) & ~size_t{7};
          break;
        case TlsClass::kEnterManaged:
          g_enter_managed.push_back({v.tp_offset, v.size, strdup(v.name.c_str())});
          break;
        case TlsClass::kMustBeZero:
          g_must_be_zero.push_back({v.tp_offset, v.size, strdup(v.name.c_str())});
          break;
        case TlsClass::kLeave:
          break;
      }
    }
    if (isolates == 0 || tids == 0 || stacks == 0) {
      error = "g_current_isolate_, thread_id or thread_stack_start not found "
              "in the node executable's .symtab";
      return;
    }
    // The names are those of file-local variables: a second variable with one
    // of them (in another file of V8) would get the same rule, and be
    // swapped and initialised as if it were the first.
    if (isolates > 1 || tids > 1 || stacks > 1 || assert_datas > 1) {
      error = "more than one thread-local named g_current_isolate_, "
              "thread_id, thread_stack_start or "
              "current_per_thread_assert_data in the node executable";
      return;
    }
  });
  return error;
}

// Runs on every JS thread that loads the addon: the computed address of
// g_current_isolate_ must hold the isolate this thread runs, and the
// must-be-zero variables must be zero while JS runs.
std::string SelfCheck(void* isolate) {
  void* seen;
  memcpy(&seen, ThreadPointer() + g_current_isolate_offset, sizeof seen);
  if (seen != isolate) {
    char m[256];
    snprintf(m, sizeof m,
             "self-check failed: the computed g_current_isolate_ holds %p, "
             "v8::Isolate::GetCurrent() is %p",
             seen, isolate);
    return m;
  }
  if (const char* bad = FirstNonZero(g_must_be_zero)) {
    return std::string("self-check failed: '") + bad +
           "' is not empty while JS runs";
  }
  return "";
}

}  // namespace

std::string InitTls(void* isolate) {
  std::string error = SetUpLayout();
  return error.empty() ? SelfCheck(isolate) : error;
}

const std::string& TlsReport() { return g_layout_report; }

void SaveTls(TlsImage* image) {
  char* tp = ThreadPointer();
  for (const SwapSlot& s : g_swap) memcpy(image->bytes + s.image_offset, tp + s.tp_offset, s.size);
}

void LoadTls(const TlsImage* image) {
  char* tp = ThreadPointer();
  for (const SwapSlot& s : g_swap) memcpy(tp + s.tp_offset, image->bytes + s.image_offset, s.size);
}

void InitTls(TlsImage* image, void* stack_top) {
  for (const SwapSlot& s : g_swap) {
    uint8_t* p = image->bytes + s.image_offset;
    memset(p, 0, s.size);
    if (s.role == TlsRole::kStackStart) memcpy(p, &stack_top, sizeof stack_top);
    if (s.role == TlsRole::kAssertData) memcpy(p, g_assert_data_initial, s.size);
  }
}

void SetTlsStackStart(TlsImage* image, void* stack_top) {
  for (const SwapSlot& s : g_swap) {
    if (s.role == TlsRole::kStackStart) {
      memcpy(image->bytes + s.image_offset, &stack_top, sizeof stack_top);
    }
  }
}

void* ExchangeStackStart(void* stack_start) {
  char* slot = ThreadPointer() + g_stack_start_offset;
  void* previous;
  memcpy(&previous, slot, sizeof previous);
  memcpy(slot, &stack_start, sizeof stack_start);
  return previous;
}

void CheckTlsBeforeSwitch() { CheckBeforeSwitchImpl(); }
void CheckTlsAfterExit() { CheckAfterExitImpl(); }

}  // namespace fibers
