# The unmodified llvm-mca of the LLVM tree with the views and options of the page.
# wasm/build.sh adds this folder as an external project and turns off the stock tool.
# A cross build configures LLVM again for its native tools, with the stock tool on.
if(LLVM_TARGET_IS_CROSSCOMPILE_HOST)
  return()
endif()

set(LLVM_LINK_COMPONENTS
  AllTargetsAsmParsers
  AllTargetsMCAs
  AllTargetsDescs
  AllTargetsDisassemblers
  AllTargetsInfos
  MCA
  MC
  MCParser
  Support
  TargetParser
  )

set(STOCK ${LLVM_MAIN_SRC_DIR}/tools/llvm-mca)
file(GLOB STOCK_SOURCES CONFIGURE_DEPENDS ${STOCK}/*.cpp ${STOCK}/Views/*.cpp)
include_directories(${STOCK} ${STOCK}/Views ${LLVM_MAIN_SRC_DIR})

add_llvm_tool(llvm-mca
  ${STOCK_SOURCES}
  Hook.cpp
  IssueEventView.cpp
  LoopBoundsView.cpp
  )
