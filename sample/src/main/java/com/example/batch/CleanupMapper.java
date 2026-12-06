package com.example.batch;

import org.apache.ibatis.annotations.Mapper;

/** 画面から呼ばれないバッチ専用 Mapper */
@Mapper
public interface CleanupMapper {
    int purgeJobLog();
}
