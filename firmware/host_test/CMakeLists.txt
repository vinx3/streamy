cmake_minimum_required(VERSION 3.16)
# The stock Apple clang (spec 7.3): Homebrew LLVM's ASan runtime hangs at start-up on this Mac.
if(APPLE AND NOT DEFINED CMAKE_C_COMPILER)
  set(CMAKE_C_COMPILER /usr/bin/clang)
endif()
project(streamy_host_test C)
set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
add_compile_options(-Wall -Wextra -Werror -Wno-unused-parameter -fsanitize=address,undefined -g)
add_link_options(-fsanitize=address,undefined)

set(C ${CMAKE_CURRENT_SOURCE_DIR}/../components)
include_directories(${C}/sy_link/include ${C}/sy_proto/include ${C}/sy_input/include
                    ${C}/sy_assets/include ${C}/sy_scene/include)

add_library(sy_portable STATIC
  ${C}/sy_link/cobs.c ${C}/sy_link/crc32.c ${C}/sy_link/frame.c ${C}/sy_link/arq.c
  ${C}/sy_proto/cbor_rd.c ${C}/sy_proto/cbor_wr.c
  ${C}/sy_input/gesture.c
  ${C}/sy_assets/blob.c ${C}/sy_assets/cache.c ${C}/sy_assets/xfer.c
  ${C}/sy_scene/model.c ${C}/sy_scene/patch.c ${C}/sy_scene/sources.c ${C}/sy_scene/mode.c
  ${C}/sy_scene/scene.c)

enable_testing()
foreach(t link_vectors link_arq proto_codec gesture assets scene)
  add_executable(test_${t} test_${t}.c)
  target_link_libraries(test_${t} sy_portable)
  add_test(NAME ${t} COMMAND test_${t})
endforeach()

# The C device link on stdin/stdout, driven by firmware/tools/hostlink/interop.ts against the TS
# host reducer from packages/protocol.
add_executable(linksim linksim.c)
target_link_libraries(linksim sy_portable)
