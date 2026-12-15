# Share Dolphin's build settings, embedded assets and JIT with the standalone
# build. Neither frontend adapter belongs in this source list.
function(add_browser_host target directory)
  add_web_executable(${target} ${ARGN}
    "${RETRO_ROOT}/engine/engine.cpp" "${RETRO_ROOT}/engine/dolphin.cpp"
    "${RETRO_ROOT}/browser/bindings.cpp")
  target_compile_definitions(${target} PRIVATE DOLPHIN_BROWSER_CLOCK)
  set_target_properties(${target} PROPERTIES RUNTIME_OUTPUT_DIRECTORY "${directory}"
    OUTPUT_NAME engine LINK_OPTIONS "${standalone_options}")
  target_link_options(${target} PRIVATE "-sJSPI=1"
    "-sJSPI_EXPORTS=['browser_boot','browser_save','browser_load','browser_stop']")
endfunction()

add_browser_host(dolphin_browser "${RETRO_ROOT}/libretro-build/browser" "${DOLPHIN_WASM_CORE_SOURCE}")
add_browser_host(dolphin_browser_probe "${RETRO_ROOT}/libretro-build/browser-probe" "${probe}" "${interpreter}")
target_compile_definitions(dolphin_browser_probe PRIVATE DOLPHIN_GUEST_PROFILE)
target_include_directories(dolphin_browser_probe PRIVATE "${RETRO_ROOT}/test")
