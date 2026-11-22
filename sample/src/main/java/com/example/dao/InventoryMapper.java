package com.example.dao;

import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;

/** @Mapper なし: Mapper XML の namespace で判定 / アノテーション SQL */
public interface InventoryMapper {

    @Select("SELECT stock FROM inv.inventory WHERE item_id = #{itemId}")
    int countStock(@Param("itemId") Long itemId);

    int decrease(@Param("itemId") Long itemId, @Param("qty") int qty);
}
